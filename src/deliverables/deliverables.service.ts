import { canAccessDeliverable } from './deliverable-access';
import { BusinessException } from '../common/business.exception';
import { ErrorCode } from '../common/error-codes';
import {
  normalizeDeliverableTaskReference,
  assertDeliverableWorkReference,
  assertWorkReferenceAgentLinks,
} from '../projects/task-work-reference';
import {
  assertPrimaryTask,
  assertDeliverableAgentLinks,
  assertTaskAgent,
  projectAgentLinks,
} from '../projects/project-work-links';
import { projectDeliverablesPath } from '../projects/workspace-structure';
import {
  requireProjectAccess,
  currentAccess,
  canReadThread,
} from '../auth/access-context';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Logger,
  OnModuleInit,
  ForbiddenException,
} from '@nestjs/common';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import * as path from 'node:path';
import { DRIZZLE_DB, type AppDatabase } from '../database/database.constants';
import {
  projects,
  projectResources,
  projectDeliverables as items,
  projectDeliverableVersions as versions,
  projectDeliverableDocuments as documents,
  projectDeliverableDocumentVersions as documentVersions,
  projectDeliverableSnapshots as snapshots,
  projectDeliverableLifecycleEvents as lifecycleEvents,
  projectDeliverableValidations as validations,
  projectDeliverableValidationEvents as validationEvents,
  projectWorkspaces,
  projectParticipants,
  projectPersonGroups,
  people,
  projectTasks,
  projectActivity,
  projectTaskActivity,
  projectTaskStatuses,
  projectAgentThreads,
  simpleChatThreads,
  type DeliverableFile,
  type DeliverableSnapshotDocument,
} from '../database/schema';
import {
  FilesService,
  type ProjectDocumentMutation,
  type FileUploadInput,
} from '../files/files.service';
import { pipeline } from 'node:stream/promises';
import { IdentityService } from '../auth/identity.service';
import {
  PROJECT_SYSTEM_DIRECTORY,
  projectSystemPath,
} from '../projects/workspace-structure';
import { ActiveFoldersService } from '../active-folders/active-folders.service';
import { documentProtectionEnabled as protectedDocuments } from '../document-publication/document-isolation';
import { registeredDocumentPath } from './document-path-alias';
import {
  migrateDeliverableDocumentRoots,
  regularPath,
  retireProjection,
} from './document-root-migration';

type Item = typeof items.$inferSelect;
export type DeliverableLifecycleStatus =
  | 'draft'
  | 'in_constitution'
  | 'finalized'
  | 'archived';
export interface DeliverableInput {
  title?: string;
  description?: string;
  criteria?: string;
  confidentiality?: 'standard' | 'restricted';
  authorizedGroupIds?: string[];
  assigneeId?: string | null;
  dueAt?: number | null;
  status?: string;
  taskIds?: string[];
  primaryTaskId?: string | null;
  conversations?: Array<{ type: 'agent' | 'simple'; id: string }>;
  version?: number;
}
export interface DeliverableDocumentActor {
  personId: string | null;
  name: string;
}
export interface OnlyOfficeVersionMetadata {
  key: string;
  changes?: Record<string, unknown>;
  serverVersion?: string;
}

export type OnlyOfficeSessionState = 'editing' | 'saving' | 'saved' | 'error';

interface OnlyOfficeSession {
  state: OnlyOfficeSessionState;
  updatedAt: number;
}

const LIFECYCLE_TRANSITIONS: Record<
  DeliverableLifecycleStatus,
  DeliverableLifecycleStatus[]
> = {
  draft: ['in_constitution', 'finalized'],
  in_constitution: ['draft', 'finalized'],
  finalized: ['in_constitution', 'archived'],
  archived: ['finalized'],
};
const MAX_FILE = 100 * 1024 * 1024;

@Injectable()
export class DeliverablesService implements OnModuleInit {
  documentStoragePolicy?: (
    projectId: string,
    resourceId: string,
    deliverableId: string,
  ) => void;
  beforeGitChange?: (projectId: string, resourceId: string) => void;
  onGitChange?: (projectId: string, resourceId: string) => void;
  async onModuleInit() {
    const logger = new Logger(DeliverablesService.name);
    const result = await migrateDeliverableDocumentRoots(this.db, (message) =>
      logger.warn(message),
    );
    if (result.migrated > 0)
      logger.log(
        `Moved ${result.migrated} retained document(s) to their deliverable root; history unchanged`,
      );
  }
  onDocumentVersion?: (
    projectId: string,
    resourceId: string,
    deliverableId: string,
    documentId: string,
  ) => void;
  private readonly onlyOfficeSessions = new Map<string, OnlyOfficeSession>();
  private readonly observedDocumentFiles = new Map<
    string,
    {
      path: string;
      version: number;
      mtime: number;
      ctime: number;
      size: number;
      inode: number;
    }
  >();
  private readonly documentWrites = new Map<string, Promise<void>>();

  withDocumentStorageTransfer<T>(
    projectId: string,
    resourceId: string,
    deliverableId: string,
    operation: () => Promise<T>,
  ) {
    this.get(projectId, resourceId, deliverableId);
    return this.serializeDocumentWrite(deliverableId, operation);
  }
  private async serializeDocumentWrite<T>(
    id: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.documentWrites.get(id) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.documentWrites.set(id, next);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.documentWrites.get(id) === next) this.documentWrites.delete(id);
    }
  }

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: AppDatabase,
    private readonly files: FilesService,
    private readonly identities: IdentityService,
    private readonly activeFolders: ActiveFoldersService,
  ) {
    this.files.projectDocumentEditable = (sourcePath) => {
      const document = this.db
        .select()
        .from(documents)
        .where(eq(documents.sourcePath, sourcePath))
        .get();
      if (!document || document.deletedAt !== null) return false;
      const item = this.db
        .select()
        .from(items)
        .where(eq(items.id, document.deliverableId))
        .get();
      const identity = currentAccess()?.identity;
      return Boolean(
        item &&
        (!identity || identity.role === 'administrator') &&
        ['draft', 'in_constitution'].includes(item.lifecycleStatus) &&
        !this.blockingOnlyOfficeSession(item.id),
      );
    };
    this.files.projectDocumentMutation = (request) =>
      this.explorerMutation(request);
  }
  /** Small permission-filtered catalog; no file paths or document histories. */
  agentCatalog(projectId: string) {
    const agentLinks = projectAgentLinks(this.db, projectId);
    requireProjectAccess(projectId);
    return this.db
      .select({ item: items, resource: projectResources })
      .from(items)
      .innerJoin(projectResources, eq(items.resourceId, projectResources.id))
      .where(
        and(
          eq(projectResources.projectId, projectId),
          eq(projectResources.type, 'deliverable_board'),
        ),
      )
      .orderBy(asc(items.id))
      .all()
      .filter(
        ({ item, resource }) =>
          !resource.config.internal &&
          this.canAccessDeliverable(projectId, item),
      )
      .map(({ item }) => ({
        id: item.id,
        resourceId: item.resourceId,
        title: item.title,
        description: item.description,
        criteria: item.criteria,
        status: item.lifecycleStatus,
        primaryTaskId: item.primaryTaskId,
        conversations: item.conversations,
        linkedAgentIds: agentLinks(item),
        version: item.version,
      }));
  }

  /** Resolve ownership from authoritative records, never from a client supplied document id. */
  private async explorerMutation(
    request: ProjectDocumentMutation,
  ): Promise<{ result: unknown } | null> {
    const canonical = async (value: string): Promise<string> => {
      const absolute = path.resolve(value);
      try {
        return await fs.realpath(absolute);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return path.join(
          await canonical(path.dirname(absolute)),
          path.basename(absolute),
        );
      }
    };
    const requested = await canonical(request.path);
    const destination =
      request.destination && request.operation !== 'rename'
        ? await canonical(request.destination)
        : null;
    const within = (parent: string, child: string) =>
      child === parent || child.startsWith(parent + path.sep);
    const rows = this.db
      .select({ item: items, project: projects, resource: projectResources })
      .from(items)
      .innerJoin(projectResources, eq(items.resourceId, projectResources.id))
      .innerJoin(projects, eq(projectResources.projectId, projects.id))
      .all();
    for (const row of rows) {
      const root = await canonical(row.project.workspacePath);
      const directory = path.join(this.deliverablesRoot(root), row.item.id);
      const registered = this.db
        .select()
        .from(documents)
        .where(eq(documents.deliverableId, row.item.id))
        .all();
      const document = registered.find(
        (entry) =>
          entry.sourcePath === requested ||
          entry.sourcePath === path.resolve(request.path) ||
          entry.previousSourcePaths.includes(path.resolve(request.path)),
      );
      const containsDocument = registered.some((entry) =>
        within(requested, entry.sourcePath),
      );
      const affectsDirectory =
        within(directory, requested) ||
        within(requested, directory) ||
        within(directory, path.resolve(request.path));
      if (
        !document &&
        !containsDocument &&
        !affectsDirectory &&
        !(
          destination &&
          (within(directory, destination) ||
            within(destination, directory) ||
            registered.some((entry) => within(destination, entry.sourcePath)) ||
            within(directory, path.resolve(request.destination!)))
        )
      )
        continue;
      this.get(row.project.id, row.resource.id, row.item.id);
      if (
        !(
          row.project.workspaceLayoutVersion >= 4 &&
          within(directory, requested)
        )
      ) {
        this.identities.requireWorkspacePath(requested);
        this.files.assertProjectPathMutable(requested);
      }
      this.requireDocumentMutable(row.item);
      if (this.blockingOnlyOfficeSession(row.item.id))
        throw new ConflictException(
          'Close the document editor before changing its files',
        );
      if (
        request.operation === 'move' ||
        request.operation === 'copy' ||
        request.operation === 'directory' ||
        (!document && path.dirname(requested) !== directory)
      )
        throw new ConflictException(
          'Use the deliverable document actions; its directory structure cannot be moved or replaced',
        );
      if (request.operation === 'rename') {
        if (!document) {
          await regularPath(root, path.resolve(request.path));
          await this.addDocumentVersion(
            row.project.id,
            row.resource.id,
            row.item.id,
            { path: requested },
            this.actor(),
          );
          return this.explorerMutation(request);
        }
        if (document.deletedAt !== null)
          throw new ConflictException(
            'Register the document before renaming it',
          );
        return {
          result: await this.renameDocument(
            row.project.id,
            row.resource.id,
            row.item.id,
            document.id,
            {
              name: request.destination,
              expectedName: document.name,
              expectedVersion: document.currentVersionNumber,
            },
          ),
        };
      }
      return this.serializeDocumentWrite(row.item.id, async () => {
        const current = this.get(row.project.id, row.resource.id, row.item.id);
        this.requireDocumentMutable(current);
        if (this.blockingOnlyOfficeSession(row.item.id))
          throw new ConflictException(
            'Close the document editor before changing its files',
          );
        const fresh = document
          ? this.getDocument(row.item.id, document.id)
          : undefined;
        if (
          request.documentId &&
          (fresh?.id !== request.documentId ||
            fresh.currentVersionNumber !== request.expectedVersion)
        )
          throw new ConflictException(
            'Document changed. Reload before saving.',
          );
        if (
          fresh &&
          (fresh.deletedAt !== null || fresh.sourcePath !== requested)
        )
          throw new ConflictException(
            'Document changed. Reload before saving.',
          );
        if (request.operation === 'delete') {
          if (!fresh) {
            await regularPath(root, path.resolve(request.path));
            const added = await this.addDocumentVersionUnlocked(
              row.project.id,
              row.resource.id,
              row.item.id,
              { path: requested },
              this.actor(),
            );
            return {
              result: this.setDocumentDeleted(
                row.project.id,
                row.resource.id,
                row.item.id,
                added.document.id,
                added.document.currentVersionNumber,
                true,
              ),
            };
          }
          // Same recoverable removal as the deliverable list: retained source and snapshots stay intact.
          return {
            result: this.setDocumentDeleted(
              row.project.id,
              row.resource.id,
              row.item.id,
              fresh.id,
              fresh.currentVersionNumber,
              true,
            ),
          };
        }
        if (request.operation === 'create' && fresh)
          throw new ConflictException(
            'Choose Upload new version for an existing document',
          );
        if (fresh && request.operation === 'upload' && !request.overwrite)
          throw new ConflictException(
            'A document already uses this name; choose Upload new version',
          );
        if (request.expectedMtime !== undefined) {
          const stat = await fs.stat(requested);
          if (Math.abs(stat.mtimeMs - request.expectedMtime) > 1000)
            throw new ConflictException(
              'File was modified since last read. Refresh and retry.',
            );
        }
        // Validate every original parent before projecting into the deliverable.
        const relative = path.relative(
          root,
          path.dirname(path.resolve(request.path)),
        );
        if (relative.startsWith('..') || path.isAbsolute(relative))
          throw new ConflictException('Document escaped its project');
        let parent = root;
        for (const part of ['', ...relative.split(path.sep)]) {
          if (part) parent = path.join(parent, part);
          const stat = await fs.lstat(parent);
          if (!stat.isDirectory() || stat.isSymbolicLink())
            throw new ConflictException('Symbolic links are not supported');
        }
        if (fresh) await regularPath(root, fresh.sourcePath);
        if (
          request.expectedSha256 !== undefined &&
          (!fresh ||
            (await this.hash(fresh.sourcePath)).sha256 !==
              request.expectedSha256)
        )
          throw BusinessException.conflict(
            ErrorCode.files.modifiedSinceRead,
            'File was modified since last read. Refresh and retry.',
          );
        const stage = await fs.mkdtemp(
          path.join(
            await this.directory(row.project.id, [
              'livrables',
              '.version-staging',
            ]),
            'explorer-',
          ),
        );
        const staged = path.join(stage, path.basename(requested));
        try {
          if (request.upload)
            await pipeline(
              request.upload.stream,
              createWriteStream(staged, {
                flags: 'wx',
              }),
            );
          else
            await fs.writeFile(staged, request.content ?? '', { flag: 'wx' });
          if (
            fresh &&
            (await this.hash(staged)).sha256 ===
              (await this.hash(fresh.sourcePath)).sha256
          )
            return {
              result: {
                path: fresh.sourcePath,
                size: (await fs.stat(staged)).size,
                mtime: (await fs.stat(fresh.sourcePath)).mtimeMs,
              },
            };
          await this.addDocumentVersionUnlocked(
            row.project.id,
            row.resource.id,
            row.item.id,
            {
              path: staged,
              expectedVersion: fresh?.currentVersionNumber,
              comment: request.comment,
            },
            this.actor(),
            fresh?.id,
            false,
            true,
            request.beforeCommit,
          );
          const stat = await fs.stat(requested);
          return {
            result: { path: requested, size: stat.size, mtime: stat.mtimeMs },
          };
        } finally {
          await fs.rm(stage, { recursive: true, force: true });
        }
      });
    }
    return null;
  }

  async uploadDocuments(
    projectId: string,
    resourceId: string,
    deliverableId: string,
    uploads: AsyncIterable<FileUploadInput>,
    input: {
      documentId?: string;
      expectedVersion?: number;
      comment?: string;
      beforeCommit?: () => void;
    },
  ) {
    this.get(projectId, resourceId, deliverableId);
    this.beforeGitChange?.(projectId, resourceId);
    const files: Array<{ path: string; size: number }> = [];
    for await (const upload of uploads) {
      this.files.validateEntryName(upload.filename);
      const document = input.documentId
        ? this.getDocument(deliverableId, input.documentId)
        : undefined;
      if (
        document &&
        (document.name !== upload.filename ||
          document.currentVersionNumber !== input.expectedVersion)
      )
        throw new ConflictException('Document changed. Reload before saving.');
      const directory = await this.directory(projectId, [
        'livrables',
        deliverableId,
      ]);
      const result = await this.explorerMutation({
        operation: 'upload',
        path: document?.sourcePath ?? path.join(directory, upload.filename),
        upload,
        overwrite: Boolean(document),
        documentId: input.documentId,
        expectedVersion: input.expectedVersion,
        comment: input.comment,
        beforeCommit: input.beforeCommit,
      });
      if (!result)
        throw new BadRequestException('Document is outside its deliverable');
      files.push(result.result as { path: string; size: number });
    }
    if (!files.length)
      throw new BadRequestException('At least one file is required');
    return { files };
  }
  contextForConversation(
    threadId: string,
    type: 'agent' | 'simple' = 'agent',
  ): string | null {
    const projectId =
      type === 'agent'
        ? this.db
            .select()
            .from(projectAgentThreads)
            .where(eq(projectAgentThreads.threadId, threadId))
            .get()?.projectId
        : this.db
            .select()
            .from(simpleChatThreads)
            .where(eq(simpleChatThreads.id, threadId))
            .get()?.projectId;
    if (!projectId) return null;
    const linked = this.db
      .select({
        id: items.id,
        title: items.title,
        description: items.description,
        criteria: items.criteria,
        status: items.status,
        confidentiality: items.confidentiality,
        authorizedGroupIds: items.authorizedGroupIds,
        workspace: projects.workspacePath,
        validatedVersionId: items.validatedVersionId,
        primaryTaskId: items.primaryTaskId,
        conversations: items.conversations,
      })
      .from(items)
      .innerJoin(projectResources, eq(items.resourceId, projectResources.id))
      .innerJoin(projects, eq(projectResources.projectId, projects.id))
      .where(
        and(
          eq(projects.id, projectId),
          type === 'simple'
            ? sql`exists (select 1 from json_each(${items.conversations}) where json_extract(value, '$.id') = ${threadId} and json_extract(value, '$.type') = ${type})`
            : undefined,
        ),
      )
      .all();
    const agentLinks = projectAgentLinks(this.db, projectId);
    const visible = linked.filter(
      (item) =>
        this.canAccessDeliverable(projectId, item) &&
        (type === 'simple' || agentLinks(item).includes(threadId)),
    );
    return visible.length
      ? '<project_deliverable_context>\nProject deliverables linked to this conversation. Use their goals and validation criteria. Save working files in the indicated directory. Do not claim validation; only a person can validate a submitted version.\n' +
          JSON.stringify(
            visible.map((item) => ({
              ...item,
              conversations: undefined,
              directory:
                this.activeFolders.get('deliverable', item.id)?.effectivePath ??
                null,
            })),
          ) +
          '\n</project_deliverable_context>'
      : null;
  }
  agentWorkspace(
    projectId: string,
    resourceId: string,
    id: string,
    version: number,
  ) {
    if (this.get(projectId, resourceId, id).version !== version)
      throw new ConflictException('Deliverable changed');
    return this.activeFolders.resolve('deliverable', id);
  }
  availableAgentIds(projectId: string, resourceId: string, id: string) {
    const item = this.get(projectId, resourceId, id);
    return this.db
      .select()
      .from(projectAgentThreads)
      .where(eq(projectAgentThreads.projectId, projectId))
      .all()
      .filter(
        ({ threadId }) =>
          canReadThread(threadId, 'agent') &&
          this.isAgentAvailable(projectId, threadId, item),
      )
      .map(({ threadId }) => threadId);
  }
  isAgentAvailable(projectId: string, threadId: string, item: Item) {
    if (
      item.conversations.some(
        (link) => link.type === 'agent' && link.id === threadId,
      )
    )
      return false;
    if (
      this.db
        .select({ id: items.id })
        .from(items)
        .where(
          sql`exists (select 1 from json_each(${items.conversations}) where json_extract(value, '$.type') = 'agent' and json_extract(value, '$.id') = ${threadId})`,
        )
        .get()
    )
      return false;
    try {
      assertDeliverableAgentLinks(
        this.db,
        projectId,
        item.primaryTaskId,
        [threadId],
        item.id,
      );
      return true;
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ConflictException
      )
        return false;
      throw error;
    }
  }
  registerAgent(
    projectId: string,
    resourceId: string,
    id: string,
    version: number,
    threadId: string,
    taskId?: string | null,
    existing = false,
  ) {
    const item = this.get(projectId, resourceId, id);
    const task = taskId
      ? this.db
          .select()
          .from(projectTasks)
          .where(eq(projectTasks.id, taskId))
          .get()
      : null;
    const parent = task?.parentTaskId
      ? this.db
          .select()
          .from(projectTasks)
          .where(eq(projectTasks.id, task.parentTaskId))
          .get()
      : null;
    const taskResource = task
      ? this.db
          .select()
          .from(projectResources)
          .where(eq(projectResources.id, task.resourceId))
          .get()
      : null;
    const belongsToVisibleTask =
      Boolean(item.primaryTaskId) &&
      task?.parentTaskId === item.primaryTaskId &&
      taskResource?.projectId === projectId &&
      parent?.resourceId === task?.resourceId;
    if (taskId && (!task || !belongsToVisibleTask))
      throw new BadRequestException(
        'The agent must be assigned through an execution subtask associated with the deliverable',
      );
    if (task?.linkedThreadId && task.linkedThreadId !== threadId)
      throw new ConflictException('This subtask already has an agent');
    const folder = this.activeFolders.get('deliverable', id);
    if (!folder || folder.state !== 'ready')
      throw new ConflictException('Deliverable active folder is unresolved');
    const bound = this.db
      .select()
      .from(projectAgentThreads)
      .where(eq(projectAgentThreads.threadId, threadId))
      .get();
    if (bound && bound.projectId !== projectId)
      throw new ConflictException(
        'Conversations cannot be moved between projects',
      );
    const now = Date.now();
    this.db.transaction((tx) => {
      if (existing) {
        if (
          !canReadThread(threadId, 'agent') ||
          !this.isAgentAvailable(projectId, threadId, item)
        )
          throw new ConflictException('This agent is no longer available');
      } else
        tx.insert(projectAgentThreads)
          .values({
            threadId,
            projectId,
            workspacePath: this.resource(projectId, resourceId).project
              .workspacePath,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing({ target: projectAgentThreads.threadId })
          .run();
      assertDeliverableAgentLinks(
        this.db,
        projectId,
        item.primaryTaskId,
        [threadId],
        item.id,
      );
      if (task)
        assertTaskAgent(
          this.db,
          projectId,
          task.id,
          threadId,
          task.parentTaskId,
        );
      if (
        !tx
          .update(items)
          .set({
            updatedByName: this.actor().name,
            conversations: [
              ...item.conversations,
              { type: 'agent', id: threadId },
            ],
            version: item.version + 1,
            updatedAt: now,
          })
          .where(and(eq(items.id, id), eq(items.version, version)))
          .run().changes
      )
        throw new ConflictException(
          'Deliverable changed during agent creation',
        );
      if (task) {
        tx.update(projectTasks)
          .set({
            linkedThreadId: threadId,
            executionMode: 'agent',
            agentState: 'ready',
            updatedAt: now,
          })
          .where(eq(projectTasks.id, task.id))
          .run();
        tx.insert(projectTaskActivity)
          .values({
            id: randomUUID(),
            resourceId: task.resourceId,
            taskId: task.id,
            taskTitle: task.title,
            parentTaskId: task.parentTaskId,
            action: 'updated',
            changes: {
              linkedThreadId: { before: null, after: threadId },
              executionMode: { before: task.executionMode, after: 'agent' },
              agentState: { before: task.agentState, after: 'ready' },
            },
            actorPersonId: currentAccess()?.identity.personId ?? null,
            actorName: currentAccess()?.identity.name ?? 'Système',
            createdAt: now,
          })
          .run();
      }
      if (!existing)
        this.activeFolders.set(
          projectId,
          'agent',
          threadId,
          {
            resourceId: folder.resourceId,
            relativePath: folder.relativePath,
          },
          { allowUnboundAgent: true },
        );
    });
  }
  versionFiles(
    projectId: string,
    resourceId: string,
    id: string,
    versionId: string,
  ) {
    this.get(projectId, resourceId, id);
    return this.getVersion(id, versionId).files;
  }
  private resource(projectId: string, resourceId: string) {
    requireProjectAccess(projectId);
    const resource = this.db
      .select()
      .from(projectResources)
      .where(
        and(
          eq(projectResources.id, resourceId),
          eq(projectResources.projectId, projectId),
          eq(projectResources.type, 'deliverable_board'),
        ),
      )
      .get();
    if (!resource)
      throw new NotFoundException('Deliverables manager not found');
    const project = this.db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .get()!;
    return { resource, project };
  }
  get(projectId: string, resourceId: string, id: string) {
    this.resource(projectId, resourceId);
    const item = this.db
      .select()
      .from(items)
      .where(and(eq(items.id, id), eq(items.resourceId, resourceId)))
      .get();
    if (!item || !this.canAccessDeliverable(projectId, item))
      throw new NotFoundException('Deliverable not found');
    return item;
  }
  private canAccessDeliverable(
    projectId: string,
    item: Pick<Item, 'confidentiality' | 'authorizedGroupIds'>,
  ) {
    return canAccessDeliverable(this.db, projectId, item);
  }

  private options(projectId: string) {
    return {
      assignees: this.db
        .select({ id: people.id, name: people.name })
        .from(projectParticipants)
        .innerJoin(people, eq(projectParticipants.personId, people.id))
        .where(
          and(
            eq(projectParticipants.projectId, projectId),
            eq(people.active, true),
          ),
        )
        .all(),
      taskManagers: this.db
        .select({
          id: projectResources.id,
          name: projectResources.name,
          config: projectResources.config,
        })
        .from(projectResources)
        .where(
          and(
            eq(projectResources.projectId, projectId),
            eq(projectResources.type, 'task_board'),
          ),
        )
        .all()
        .filter((resource) => resource.config.internal !== true)
        .map((resource) => ({ id: resource.id, name: resource.name })),
      personGroups: this.db
        .select({ id: projectPersonGroups.id, name: projectPersonGroups.name })
        .from(projectPersonGroups)
        .where(eq(projectPersonGroups.projectId, projectId))
        .all()
        .sort((a, b) => a.name.localeCompare(b.name)),
      tasks: this.db
        .select({
          id: projectTasks.id,
          updatedAt: projectTasks.updatedAt,
          title: projectTasks.title,
          resourceId: projectTasks.resourceId,
          parentTaskId: projectTasks.parentTaskId,
          status: projectTaskStatuses.name,
          progress: projectTasks.progress,
          subtaskStatus: projectTasks.subtaskStatus,
          dueAt: projectTasks.dueAt,
          assigneeId: projectTasks.assigneeId,
          assigneeName: people.name,
          linkedThreadId: projectTasks.linkedThreadId,
          resourceConfig: projectResources.config,
        })
        .from(projectTasks)
        .innerJoin(
          projectResources,
          eq(projectTasks.resourceId, projectResources.id),
        )
        .innerJoin(
          projectTaskStatuses,
          eq(projectTasks.statusId, projectTaskStatuses.id),
        )
        .leftJoin(people, eq(projectTasks.assigneeId, people.id))
        .where(eq(projectResources.projectId, projectId))
        .all()
        .filter((task) => task.resourceConfig.internal !== true)
        .map((task) => ({
          id: task.id,
          updatedAt: task.updatedAt,
          title: task.title,
          resourceId: task.resourceId,
          parentTaskId: task.parentTaskId,
          status: task.status,
          progress: task.progress,
          subtaskStatus: task.subtaskStatus,
          dueAt: task.dueAt,
          assigneeId: task.assigneeId,
          assigneeName: task.assigneeName,
          linkedThreadId: task.linkedThreadId,
        })),
      conversations: [
        ...this.db
          .select({ id: projectAgentThreads.threadId })
          .from(projectAgentThreads)
          .where(eq(projectAgentThreads.projectId, projectId))
          .all()
          .map((row) => ({ ...row, type: 'agent' as const, title: row.id })),
        ...this.db
          .select({ id: simpleChatThreads.id, title: simpleChatThreads.title })
          .from(simpleChatThreads)
          .where(eq(simpleChatThreads.projectId, projectId))
          .all()
          .map((row) => ({ ...row, type: 'simple' as const })),
      ],
    };
  }
  board(projectId: string, resourceId: string) {
    const agentLinks = projectAgentLinks(this.db, projectId);
    const context = this.resource(projectId, resourceId);
    const records = this.db
      .select()
      .from(items)
      .where(eq(items.resourceId, resourceId))
      .orderBy(desc(items.updatedAt))
      .all()
      .filter((item) => this.canAccessDeliverable(projectId, item));
    const history = records.length
      ? this.db
          .select()
          .from(versions)
          .where(
            inArray(
              versions.deliverableId,
              records.map((row) => row.id),
            ),
          )
          .orderBy(desc(versions.number))
          .all()
      : [];
    const documentRows = records.length
      ? this.db
          .select()
          .from(documents)
          .where(
            inArray(
              documents.deliverableId,
              records.map((row) => row.id),
            ),
          )
          .all()
      : [];
    const documentHistory = documentRows.length
      ? this.db
          .select()
          .from(documentVersions)
          .where(
            inArray(
              documentVersions.documentId,
              documentRows.map((row) => row.id),
            ),
          )
          .orderBy(desc(documentVersions.number))
          .all()
      : [];
    const lifecycleHistory = records.length
      ? this.db
          .select()
          .from(lifecycleEvents)
          .where(
            inArray(
              lifecycleEvents.deliverableId,
              records.map((row) => row.id),
            ),
          )
          .orderBy(desc(lifecycleEvents.createdAt))
          .all()
      : [];
    const snapshotHistory = records.length
      ? this.db
          .select()
          .from(snapshots)
          .where(
            inArray(
              snapshots.deliverableId,
              records.map((row) => row.id),
            ),
          )
          .orderBy(desc(snapshots.createdAt))
          .all()
      : [];
    const validationHistory = records.length
      ? this.db
          .select()
          .from(validations)
          .where(
            inArray(
              validations.deliverableId,
              records.map((row) => row.id),
            ),
          )
          .orderBy(desc(validations.requestedAt))
          .all()
      : [];
    const validationEventHistory = records.length
      ? this.db
          .select()
          .from(validationEvents)
          .where(
            inArray(
              validationEvents.deliverableId,
              records.map((row) => row.id),
            ),
          )
          .orderBy(desc(validationEvents.createdAt))
          .all()
      : [];
    const activityHistory = records.length
      ? this.db
          .select()
          .from(projectActivity)
          .where(
            and(
              eq(projectActivity.projectId, projectId),
              eq(projectActivity.entityType, 'deliverable_history'),
              inArray(
                projectActivity.entityId,
                records.map((row) => row.id),
              ),
            ),
          )
          .orderBy(desc(projectActivity.createdAt))
          .all()
      : [];
    return {
      ...context,
      ...this.options(projectId),
      deliverables: records.map((item) => ({
        ...item,
        linkedAgentIds: agentLinks(item),
        activityEvents: activityHistory.filter(
          (event) => event.entityId === item.id,
        ),
        activeFolder: this.activeFolders.get('deliverable', item.id),
        validationStatus: this.effectiveValidationStatus(
          item,
          documentRows.filter(
            (document) =>
              document.deliverableId === item.id && document.deletedAt === null,
          ),
          documentHistory,
          snapshotHistory,
          validationHistory.filter(
            (validation) => validation.deliverableId === item.id,
          ),
        ),
        directory:
          this.activeFolders.get('deliverable', item.id)?.effectivePath ??
          path.join(
            this.deliverablesRoot(context.project.workspacePath),
            item.id,
          ),
        versions: history.filter(
          (version) =>
            version.deliverableId === item.id &&
            version.files.every((file) => this.canReadSource(file.sourcePath)),
        ),
        documents: documentRows
          .filter((document) => document.deliverableId === item.id)
          .map((document) => ({
            ...document,
            protectedSource: protectedDocuments(),
            versions: documentHistory.filter(
              (version) => version.documentId === document.id,
            ),
          })),
        lifecycleEvents: lifecycleHistory.filter(
          (event) => event.deliverableId === item.id,
        ),
        snapshots: snapshotHistory.filter(
          (snapshot) => snapshot.deliverableId === item.id,
        ),
        validations: validationHistory
          .filter((validation) => validation.deliverableId === item.id)
          .map((validation) => ({
            ...validation,
            effectiveStatus:
              ['pending', 'approved'].includes(validation.status) &&
              !this.snapshotIsCurrent(
                validation.snapshotId,
                documentRows.filter(
                  (document) =>
                    document.deliverableId === item.id &&
                    document.deletedAt === null,
                ),
                documentHistory,
                snapshotHistory,
              )
                ? ('outdated' as const)
                : validation.status,
          })),
        validationEvents: validationEventHistory.filter(
          (event) => event.deliverableId === item.id,
        ),
      })),
    };
  }

  private effectiveValidationStatus(
    item: Item,
    currentDocuments: Array<typeof documents.$inferSelect>,
    versionHistory: Array<typeof documentVersions.$inferSelect>,
    snapshotHistory: Array<typeof snapshots.$inferSelect>,
    validationHistory: Array<typeof validations.$inferSelect>,
  ): Item['validationStatus'] {
    if (!item.validationRequired) return 'not_required';
    const pending =
      item.validationStatus === 'pending'
        ? validationHistory.find(
            (validation) => validation.status === 'pending',
          )
        : undefined;
    if (pending)
      return this.snapshotIsCurrent(
        pending.snapshotId,
        currentDocuments,
        versionHistory,
        snapshotHistory,
      )
        ? 'pending'
        : 'outdated';
    if (
      item.lastApprovedSnapshotId &&
      this.snapshotIsCurrent(
        item.lastApprovedSnapshotId,
        currentDocuments,
        versionHistory,
        snapshotHistory,
      )
    )
      return 'approved';
    if (item.lastApprovedSnapshotId) return 'outdated';
    return item.validationStatus;
  }

  private snapshotIsCurrent(
    snapshotId: string,
    currentDocuments: Array<typeof documents.$inferSelect>,
    versionHistory: Array<typeof documentVersions.$inferSelect>,
    snapshotHistory: Array<typeof snapshots.$inferSelect>,
  ) {
    const snapshot = snapshotHistory.find((entry) => entry.id === snapshotId);
    if (!snapshot || snapshot.documents.length !== currentDocuments.length)
      return false;
    return currentDocuments.every((document) => {
      const version = versionHistory.find(
        (entry) =>
          entry.documentId === document.id &&
          entry.number === document.currentVersionNumber,
      );
      if (!version) return false;
      return snapshot.documents.some(
        (entry) =>
          entry.documentId === document.id &&
          entry.documentVersionId === version.id &&
          entry.sha256 === version.sha256,
      );
    });
  }
  private text(value: unknown, max: number, required = false) {
    if (
      typeof value !== 'string' ||
      value.length > max ||
      (required && !value.trim())
    )
      throw new BadRequestException('Invalid deliverable text');
    return required ? value.trim() : value;
  }
  private changes(projectId: string, input: DeliverableInput, current?: Item) {
    const options = this.options(projectId);
    const assigneeId =
      input.assigneeId === undefined
        ? (current?.assigneeId ?? null)
        : input.assigneeId || null;
    if (
      assigneeId &&
      !options.assignees.some((p) => p.id === assigneeId) &&
      assigneeId !== current?.assigneeId
    )
      throw new BadRequestException(
        'Responsible person must be an active project participant',
      );
    const dueAt =
      input.dueAt === undefined ? (current?.dueAt ?? null) : input.dueAt;
    if (
      dueAt !== null &&
      (!Number.isSafeInteger(dueAt) || dueAt < 0 || dueAt > 8640000000000000)
    )
      throw new BadRequestException('Invalid due date');
    const status = input.status ?? current?.status ?? 'planned';
    if (
      !['planned', 'in_progress', 'review'].includes(status) &&
      !(status === 'validated' && current?.status === 'validated')
    )
      throw new BadRequestException(
        'Validate a submitted version to validate a deliverable',
      );
    const taskIds = input.taskIds ?? current?.taskIds ?? [];
    const primaryTaskId =
      input.primaryTaskId === undefined
        ? (current?.primaryTaskId ?? null)
        : input.primaryTaskId || null;
    const conversations = input.conversations ?? current?.conversations ?? [];
    const confidentiality =
      input.confidentiality ?? current?.confidentiality ?? 'standard';
    if (!['standard', 'restricted'].includes(confidentiality))
      throw new BadRequestException('Invalid deliverable confidentiality');
    const authorizedGroupIds = [
      ...new Set(input.authorizedGroupIds ?? current?.authorizedGroupIds ?? []),
    ];
    if (
      authorizedGroupIds.length > 100 ||
      authorizedGroupIds.some(
        (id) =>
          typeof id !== 'string' ||
          !options.personGroups.some((group) => group.id === id),
      )
    )
      throw new BadRequestException('Groups must belong to this project');
    if (confidentiality === 'restricted' && !authorizedGroupIds.length)
      throw new BadRequestException(
        'A restricted deliverable requires at least one group',
      );
    if (
      !Array.isArray(taskIds) ||
      taskIds.length > 100 ||
      taskIds.some(
        (id) =>
          typeof id !== 'string' ||
          (!options.tasks.some((t) => t.id === id) &&
            !current?.taskIds.includes(id)),
      )
    )
      throw new BadRequestException('Tasks must belong to this project');
    if (primaryTaskId)
      assertPrimaryTask(this.db, projectId, primaryTaskId, current?.id);
    if (
      !Array.isArray(conversations) ||
      conversations.length > 100 ||
      conversations.some(
        (link) =>
          !link ||
          !['agent', 'simple'].includes(link.type) ||
          typeof link.id !== 'string' ||
          (!options.conversations.some(
            (c) => c.id === link.id && c.type === link.type,
          ) &&
            !current?.conversations.some(
              (c) => c.id === link.id && c.type === link.type,
            )),
      )
    )
      throw new BadRequestException(
        'Conversations must belong to this project',
      );
    assertDeliverableAgentLinks(
      this.db,
      projectId,
      primaryTaskId,
      conversations
        .filter((link) => link.type === 'agent')
        .map((link) => link.id),
      current?.id,
    );
    return {
      title:
        input.title === undefined && current
          ? current.title
          : this.text(input.title, 160, true),
      description:
        input.description === undefined
          ? (current?.description ?? '')
          : this.text(input.description, 20000),
      criteria:
        input.criteria === undefined
          ? (current?.criteria ?? '')
          : this.text(input.criteria, 10000),
      confidentiality,
      authorizedGroupIds:
        confidentiality === 'restricted' ? authorizedGroupIds : [],
      assigneeId,
      dueAt,
      status,
      taskIds: [...new Set(taskIds)],
      primaryTaskId,
      conversations,
    };
  }
  private async directory(projectId: string, parts: string[], create = true) {
    const project = this.db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .get();
    if (!project || project.workspaceLayoutVersion < 1)
      throw new ConflictException('Primary workspace is required');
    const target =
      parts[0] === PROJECT_SYSTEM_DIRECTORY
        ? path.join(
            projectSystemPath(
              project.workspacePath,
              project.workspaceLayoutVersion,
            ),
            ...parts.slice(1),
          )
        : parts[0] === 'livrables' && project.workspaceLayoutVersion >= 4
          ? path.join(
              this.deliverablesRoot(project.workspacePath),
              ...parts.slice(1),
            )
          : path.join(project.workspacePath, ...parts);
    let directory =
      project.workspaceLayoutVersion === 3
        ? path.dirname(project.workspacePath)
        : project.workspacePath;
    const resolvedParts = path
      .relative(directory, target)
      .split(path.sep)
      .filter(Boolean);
    for (const part of ['', ...resolvedParts]) {
      if (part) {
        directory = path.join(directory, part);
        if (create)
          await fs
            .mkdir(directory, { recursive: false })
            .catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'EEXIST') throw error;
            });
      }
      const stat = await fs.lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new ConflictException(
          'Deliverable directories must not be symbolic links',
        );
    }
    return directory;
  }
  async create(
    projectId: string,
    resourceId: string,
    input: DeliverableInput,
    beforeCommit?: () => void,
  ) {
    this.resource(projectId, resourceId);
    this.beforeGitChange?.(projectId, resourceId);
    const values = this.changes(projectId, input);
    const id = randomUUID(),
      now = Date.now();
    await this.directory(projectId, ['livrables', id]);
    this.beforeGitChange?.(projectId, resourceId);
    beforeCommit?.();
    const actor = this.actor();
    const created = this.db.transaction((tx) => {
      if (values.primaryTaskId)
        assertPrimaryTask(this.db, projectId, values.primaryTaskId);
      const created = tx
        .insert(items)
        .values({
          id,
          resourceId,
          ...values,
          createdByName: actor.name,
          updatedByName: actor.name,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
      if (values.primaryTaskId) {
        normalizeDeliverableTaskReference(this.db, values.primaryTaskId, true);
        assertWorkReferenceAgentLinks(this.db, values.primaryTaskId);
      }
      assertDeliverableAgentLinks(
        this.db,
        projectId,
        created.primaryTaskId,
        created.conversations
          .filter((link) => link.type === 'agent')
          .map((link) => link.id),
        created.id,
      );
      assertDeliverableWorkReference(this.db, created);
      tx.insert(lifecycleEvents)
        .values({
          id: randomUUID(),
          deliverableId: id,
          fromStatus: null,
          toStatus: 'draft',
          actorPersonId: actor.personId,
          actorName: actor.name,
          createdAt: now,
        })
        .run();
      return created;
    });
    this.activeFolders.setFromAbsolutePath(
      projectId,
      'deliverable',
      id,
      path.join(
        this.deliverablesRoot(
          this.resource(projectId, resourceId).project.workspacePath,
        ),
        id,
      ),
    );
    this.onGitChange?.(projectId, resourceId);
    return created;
  }
  async linkPrimaryTask(
    projectId: string,
    resourceId: string,
    input: {
      taskId: string;
      expectedTaskUpdatedAt: number;
      deliverableId?: string;
      expectedVersion?: number;
      title?: string;
    },
  ) {
    if (
      !input ||
      typeof input.taskId !== 'string' ||
      !input.taskId ||
      !Number.isSafeInteger(input.expectedTaskUpdatedAt)
    )
      throw new BadRequestException('Invalid task association');
    this.resource(projectId, resourceId);
    const check = () => {
      const task = this.db
        .select({ task: projectTasks, resource: projectResources })
        .from(projectTasks)
        .innerJoin(
          projectResources,
          eq(projectResources.id, projectTasks.resourceId),
        )
        .where(eq(projectTasks.id, input.taskId))
        .get();
      if (
        !task ||
        task.resource.projectId !== projectId ||
        task.task.parentTaskId !== null ||
        task.task.updatedAt !== input.expectedTaskUpdatedAt
      )
        throw new ConflictException(
          'Task changed. Reload before linking a deliverable.',
        );
      const attached = this.db
        .select()
        .from(items)
        .where(eq(items.primaryTaskId, input.taskId))
        .get();
      if (attached)
        throw new ConflictException(
          'This task already has a primary deliverable',
        );
    };
    check();
    if (input.deliverableId) {
      const item = this.get(projectId, resourceId, input.deliverableId);
      this.requireDocumentMutable(item);
      if (item.primaryTaskId)
        throw new ConflictException(
          'This deliverable already has a primary task',
        );
      return this.update(projectId, resourceId, item.id, {
        primaryTaskId: input.taskId,
        version: input.expectedVersion,
      });
    }
    return this.create(
      projectId,
      resourceId,
      { title: input.title, primaryTaskId: input.taskId },
      check,
    );
  }

  update(
    projectId: string,
    resourceId: string,
    id: string,
    input: DeliverableInput,
  ) {
    const current = this.get(projectId, resourceId, id);
    this.beforeGitChange?.(projectId, resourceId);
    if (current.lifecycleStatus === 'archived')
      throw new ConflictException('Archived deliverables are read-only');
    if (input.version !== current.version)
      throw new ConflictException('Deliverable changed. Reload before saving.');
    const actor = this.actor();
    const changes = this.changes(projectId, input, current);
    const now = Date.now();
    return this.db.transaction((tx) => {
      if (changes.primaryTaskId)
        assertPrimaryTask(this.db, projectId, changes.primaryTaskId, id);
      const changed = tx
        .update(items)
        .set({
          updatedByName: actor.name,
          ...changes,
          version: current.version + 1,
          updatedAt: now,
        })
        .where(and(eq(items.id, id), eq(items.version, current.version)))
        .returning()
        .get();
      if (!changed)
        throw new ConflictException(
          'Deliverable changed. Reload before saving.',
        );
      if (current.primaryTaskId !== changed.primaryTaskId) {
        for (const mainId of new Set([
          current.primaryTaskId,
          changed.primaryTaskId,
        ])) {
          if (mainId) {
            normalizeDeliverableTaskReference(this.db, mainId, true);
            assertWorkReferenceAgentLinks(this.db, mainId);
          }
        }
      }
      assertDeliverableAgentLinks(
        this.db,
        projectId,
        changed.primaryTaskId,
        changed.conversations
          .filter((link) => link.type === 'agent')
          .map((link) => link.id),
        changed.id,
      );
      assertDeliverableWorkReference(this.db, changed);
      const fields = Object.keys(changes).filter(
        (key) =>
          JSON.stringify(current[key as keyof Item]) !==
          JSON.stringify(changes[key as keyof typeof changes]),
      );
      if (fields.length)
        tx.insert(projectActivity)
          .values({
            id: randomUUID(),
            projectId,
            entityType: 'deliverable_history',
            entityId: id,
            action: 'deliverable_updated',
            label: changed.title,
            details: { fields },
            actorPersonId: actor.personId,
            actorName: actor.name,
            createdAt: now,
          })
          .run();
      this.onGitChange?.(projectId, resourceId);
      return changed;
    });
  }

  transitionLifecycle(
    projectId: string,
    resourceId: string,
    id: string,
    input: { target?: unknown; version?: unknown },
  ) {
    const current = this.get(projectId, resourceId, id);
    const target = input.target as DeliverableLifecycleStatus;
    if (
      !Number.isSafeInteger(input.version) ||
      input.version !== current.version
    )
      throw new ConflictException('Deliverable changed. Reload before saving.');
    if (!LIFECYCLE_TRANSITIONS[current.lifecycleStatus].includes(target))
      throw new BadRequestException('Invalid deliverable lifecycle transition');

    const actor = this.actor();
    const now = Date.now();
    let snapshotId: string | null = null;
    let snapshotDocuments: DeliverableSnapshotDocument[] = [];
    if (target === 'finalized' && current.lifecycleStatus !== 'archived') {
      const blockingSession = this.blockingOnlyOfficeSession(id);
      if (blockingSession)
        throw new ConflictException(
          blockingSession.state === 'error'
            ? 'Resolve the OnlyOffice save error before finalizing the deliverable'
            : 'Wait for OnlyOffice documents to finish saving and close their editors before finalizing the deliverable',
        );
      const activeDocuments = this.db
        .select()
        .from(documents)
        .where(
          and(
            eq(documents.deliverableId, id),
            sql`${documents.deletedAt} is null`,
          ),
        )
        .all();
      if (!activeDocuments.length)
        throw new ConflictException(
          'A deliverable needs at least one document before finalization',
        );
      snapshotDocuments = activeDocuments.map((document) => {
        const version = this.db
          .select()
          .from(documentVersions)
          .where(
            and(
              eq(documentVersions.documentId, document.id),
              eq(documentVersions.number, document.currentVersionNumber),
            ),
          )
          .get();
        if (!version)
          throw new ConflictException('A current document version is missing');
        return {
          documentId: document.id,
          documentVersionId: version.id,
          versionNumber: version.number,
          sha256: version.sha256,
        };
      });
      snapshotId = randomUUID();
    }

    return this.db.transaction((tx) => {
      if (snapshotId) {
        tx.insert(snapshots)
          .values({
            id: snapshotId,
            deliverableId: id,
            documents: snapshotDocuments,
            createdByPersonId: actor.personId,
            createdByName: actor.name,
            createdAt: now,
          })
          .run();
      }
      const changed = tx
        .update(items)
        .set({
          updatedByName: actor.name,
          lifecycleStatus: target,
          ...(snapshotId
            ? {
                currentSnapshotId: snapshotId,
                finalizedAt: now,
                finalizedByPersonId: actor.personId,
                finalizedByName: actor.name,
              }
            : {}),
          version: current.version + 1,
          updatedAt: now,
        })
        .where(and(eq(items.id, id), eq(items.version, current.version)))
        .run();
      if (!changed.changes)
        throw new ConflictException('Deliverable changed during transition');
      tx.insert(lifecycleEvents)
        .values({
          id: randomUUID(),
          deliverableId: id,
          fromStatus: current.lifecycleStatus,
          toStatus: target,
          snapshotId,
          actorPersonId: actor.personId,
          actorName: actor.name,
          createdAt: now,
        })
        .run();
      return tx.select().from(items).where(eq(items.id, id)).get()!;
    });
  }

  private actor(): DeliverableDocumentActor {
    const identity = currentAccess()?.identity;
    return {
      personId: identity?.personId ?? null,
      name: identity?.name ?? 'System',
    };
  }

  private requireDocumentMutable(item: Item) {
    const resource = this.db
      .select()
      .from(projectResources)
      .where(eq(projectResources.id, item.resourceId))
      .get();
    if (resource) {
      this.documentStoragePolicy?.(
        resource.projectId,
        item.resourceId,
        item.id,
      );
      this.beforeGitChange?.(resource.projectId, item.resourceId);
    }
    if (
      item.lifecycleStatus !== 'draft' &&
      item.lifecycleStatus !== 'in_constitution'
    )
      throw new ConflictException(
        'Reopen the deliverable before changing its documents',
      );
  }
  remove(projectId: string, resourceId: string, id: string, version: number) {
    this.beforeGitChange?.(projectId, resourceId);
    const current = this.get(projectId, resourceId, id);
    if (
      ['finalized', 'archived'].includes(current.lifecycleStatus) &&
      currentAccess()?.identity.role !== 'administrator'
    )
      throw new ForbiddenException(
        'Only an administrator can delete a finalized or archived deliverable',
      );
    if (
      !this.db
        .delete(items)
        .where(and(eq(items.id, id), eq(items.version, version)))
        .run().changes
    )
      throw new ConflictException(
        'Deliverable changed. Reload before removing.',
      );
    this.activeFolders.removeContext('deliverable', id);
    this.onGitChange?.(projectId, resourceId);
    return { ok: true, filesPreserved: true };
  }
  /** Reconcile retained sources by document identity, independently of agent/deliverable links.
   * Immutable prior snapshots are retained; attribution is explicitly observational.
   */
  async captureChangedProjectDocuments(
    projectId: string,
    actor: DeliverableDocumentActor,
  ) {
    requireProjectAccess(projectId);
    const resources = this.db
      .select()
      .from(projectResources)
      .where(
        and(
          eq(projectResources.projectId, projectId),
          eq(projectResources.type, 'deliverable_board'),
        ),
      )
      .all();
    let captured = 0;
    for (const resource of resources) {
      const board = this.board(projectId, resource.id);
      for (const item of board.deliverables) {
        if (this.blockingOnlyOfficeSession(item.id)) continue;
        if (!['draft', 'in_constitution'].includes(item.lifecycleStatus))
          continue;
        for (const document of item.documents) {
          if (
            document.deletedAt !== null ||
            !this.canReadSource(document.sourcePath)
          )
            continue;
          const latest = document.versions.find(
            (version) => version.number === document.currentVersionNumber,
          );
          if (!latest) continue;
          await this.serializeDocumentWrite(item.id, async () => {
            const fresh = this.getDocument(item.id, document.id);
            if (
              fresh.currentVersionNumber !== document.currentVersionNumber ||
              fresh.deletedAt !== null
            )
              return;
            const stat = await fs.lstat(fresh.sourcePath);
            if (
              !stat.isFile() ||
              stat.isSymbolicLink() ||
              stat.nlink !== 1 ||
              stat.size > MAX_FILE
            )
              throw new ConflictException('Invalid retained document source');
            const observed = {
              path: fresh.sourcePath,
              version: fresh.currentVersionNumber,
              mtime: stat.mtimeMs,
              ctime: stat.ctimeMs,
              size: stat.size,
              inode: stat.ino,
            };
            const previous = this.observedDocumentFiles.get(document.id);
            if (
              previous &&
              Object.keys(observed).every(
                (key) =>
                  previous[key as keyof typeof previous] ===
                  observed[key as keyof typeof observed],
              )
            )
              return;
            if (this.observedDocumentFiles.size > 10000)
              this.observedDocumentFiles.clear();
            if ((await this.hash(fresh.sourcePath)).sha256 === latest.sha256) {
              this.observedDocumentFiles.set(document.id, observed);
              return;
            }
            const saved = await this.addDocumentVersionUnlocked(
              projectId,
              resource.id,
              item.id,
              {
                path: fresh.sourcePath,
                expectedVersion: fresh.currentVersionNumber,
                comment:
                  'Modification du fichier conservé détectée pendant le tour de cet agent ; attribution observée, non exclusive.',
              },
              actor,
              document.id,
            );
            this.observedDocumentFiles.set(document.id, {
              ...observed,
              version: saved.version.number,
            });
            captured++;
          });
        }
      }
    }
    return captured;
  }

  private async hash(file: string) {
    const digest = createHash('sha256');
    let size = 0;
    for await (const chunk of createReadStream(file)) {
      const buffer = chunk as Buffer;
      size += buffer.length;
      if (size > MAX_FILE)
        throw new BadRequestException('File exceeds 100 MiB');
      digest.update(buffer);
    }
    return { sha256: digest.digest('hex'), size };
  }
  async submit(
    projectId: string,
    resourceId: string,
    id: string,
    input: { paths: string[]; note?: string; version: number },
  ) {
    if (protectedDocuments())
      throw new ConflictException(
        'Save documents as new versions before submitting them for validation',
      );
    const current = this.get(projectId, resourceId, id);
    this.requireDocumentMutable(current);
    if (current.version !== input.version)
      throw new ConflictException(
        'Deliverable changed. Reload before submitting.',
      );
    if (
      !Array.isArray(input.paths) ||
      !input.paths.length ||
      input.paths.length > 10 ||
      input.paths.some((value) => typeof value !== 'string')
    )
      throw new BadRequestException('Provide between one and ten file paths');
    const note = this.text(input.note ?? '', 4000);
    const roots = await Promise.all(
      this.db
        .select()
        .from(projectWorkspaces)
        .where(eq(projectWorkspaces.projectId, projectId))
        .all()
        .map((w) => fs.realpath(w.path).catch(() => null)),
    );
    const versionId = randomUUID();
    const folder = await this.directory(projectId, [
      PROJECT_SYSTEM_DIRECTORY,
      'history',
      'deliverables',
      id,
      versionId,
    ]);
    const files: DeliverableFile[] = [];
    try {
      let total = 0;
      for (const [index, source] of input.paths.entries()) {
        const sourcePath = await this.files.resolveSafePath(source);
        // Snapshots are shared project outputs, so never copy server credentials
        // into a project even when an administrator attached a broad workspace.
        const ownedProjection =
          this.resource(projectId, resourceId).project.workspaceLayoutVersion >=
            4 &&
          path.dirname(sourcePath) ===
            path.join(
              this.deliverablesRoot(
                this.resource(projectId, resourceId).project.workspacePath,
              ),
              id,
            );
        if (!ownedProjection) this.identities.requireWorkspacePath(sourcePath);
        if (
          !roots.some((root) => root && sourcePath.startsWith(root + path.sep))
        )
          throw new BadRequestException(
            'Files must belong to a project workspace',
          );
        if (!ownedProjection) this.files.assertProjectPathMutable(sourcePath);
        const stat = await fs.stat(sourcePath);
        if (
          !stat.isFile() ||
          stat.size > MAX_FILE ||
          (total += stat.size) > 200 * 1024 * 1024
        )
          throw new BadRequestException(
            'Invalid file or version exceeds 200 MiB',
          );
        const name = path.basename(sourcePath),
          snapshotPath = path.join(folder, `${index}-${name}`);
        await fs.copyFile(sourcePath, snapshotPath, constants.COPYFILE_EXCL);
        const after = await fs.stat(sourcePath);
        if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs)
          throw new ConflictException('Source file changed during submission');
        files.push({
          name,
          sourcePath,
          snapshotPath,
          ...(await this.hash(snapshotPath)),
        });
      }
      return this.db.transaction((tx) => {
        const existing = tx
          .select()
          .from(versions)
          .where(eq(versions.deliverableId, id))
          .all();
        const created = tx
          .insert(versions)
          .values({
            id: versionId,
            deliverableId: id,
            number: Math.max(0, ...existing.map((v) => v.number)) + 1,
            note,
            files,
            createdAt: Date.now(),
          })
          .returning()
          .get();
        const access = currentAccess();
        for (const file of files) {
          let document = tx
            .select()
            .from(documents)
            .where(
              and(
                eq(documents.deliverableId, id),
                eq(documents.sourcePath, file.sourcePath),
              ),
            )
            .get();
          if (!document) {
            const documentId = randomUUID();
            document = tx
              .insert(documents)
              .values({
                id: documentId,
                deliverableId: id,
                name: file.name,
                format: path.extname(file.name).slice(1).toLowerCase(),
                sourcePath: file.sourcePath,
                currentVersionNumber: 0,
                createdAt: created.createdAt,
                updatedAt: created.createdAt,
              })
              .returning()
              .get();
          }
          const latest = tx
            .select()
            .from(documentVersions)
            .where(eq(documentVersions.documentId, document.id))
            .orderBy(desc(documentVersions.number))
            .get();
          if (latest?.sha256 === file.sha256) continue;
          const number = (latest?.number ?? 0) + 1;
          tx.insert(documentVersions)
            .values({
              id: randomUUID(),
              documentId: document.id,
              number,
              fileName: file.name,
              sourcePath: file.sourcePath,
              snapshotPath: file.snapshotPath,
              size: file.size,
              sha256: file.sha256,
              authorPersonId: access?.identity.personId ?? null,
              authorName: access?.identity.name ?? 'Utilisateur',
              comment: note,
              createdAt: created.createdAt,
            })
            .run();
          tx.update(documents)
            .set({
              name: file.name,
              format: path.extname(file.name).slice(1).toLowerCase(),
              currentVersionNumber: number,
              deletedAt: null,
              updatedAt: created.createdAt,
            })
            .where(eq(documents.id, document.id))
            .run();
        }
        if (
          !tx
            .update(items)
            .set({
              updatedByName: this.actor().name,
              status: 'review',
              ...(current.lifecycleStatus === 'draft'
                ? { lifecycleStatus: 'in_constitution' as const }
                : {}),
              version: current.version + 1,
              updatedAt: Date.now(),
            })
            .where(and(eq(items.id, id), eq(items.version, current.version)))
            .run().changes
        )
          throw new ConflictException('Deliverable changed during submission');
        if (current.lifecycleStatus === 'draft')
          tx.insert(lifecycleEvents)
            .values({
              id: randomUUID(),
              deliverableId: id,
              fromStatus: 'draft',
              toStatus: 'in_constitution',
              actorPersonId: access?.identity.personId ?? null,
              actorName: access?.identity.name ?? 'Utilisateur',
              createdAt: Date.now(),
            })
            .run();
        this.onGitChange?.(projectId, resourceId);
        return created;
      });
    } catch (error) {
      await fs.rm(folder, { recursive: true, force: true });
      throw error;
    }
  }

  documents(projectId: string, resourceId: string, deliverableId: string) {
    this.get(projectId, resourceId, deliverableId);
    const rows = this.db
      .select()
      .from(documents)
      .where(eq(documents.deliverableId, deliverableId))
      .orderBy(desc(documents.updatedAt))
      .all();
    const history = rows.length
      ? this.db
          .select()
          .from(documentVersions)
          .where(
            inArray(
              documentVersions.documentId,
              rows.map((row) => row.id),
            ),
          )
          .orderBy(desc(documentVersions.number))
          .all()
      : [];
    return rows.map((document) => ({
      ...document,
      protectedSource: protectedDocuments(),
      versions: history.filter((version) => version.documentId === document.id),
    }));
  }

  async addDocumentVersion(
    projectId: string,
    resourceId: string,
    deliverableId: string,
    input: {
      path?: unknown;
      comment?: unknown;
      expectedVersion?: unknown;
    },
    actor: DeliverableDocumentActor,
    documentId?: string,
    trustedOnlyOffice = false,
    stagedUpload = false,
  ) {
    return this.serializeDocumentWrite(deliverableId, () =>
      this.addDocumentVersionUnlocked(
        projectId,
        resourceId,
        deliverableId,
        input,
        actor,
        documentId,
        trustedOnlyOffice,
        stagedUpload,
      ),
    );
  }

  private async addDocumentVersionUnlocked(
    projectId: string,
    resourceId: string,
    deliverableId: string,
    input: { path?: unknown; comment?: unknown; expectedVersion?: unknown },
    actor: DeliverableDocumentActor,
    documentId?: string,
    trustedOnlyOffice = false,
    stagedUpload = false,
    beforeCommit?: () => void,
  ) {
    const deliverable = this.get(projectId, resourceId, deliverableId);
    this.requireDocumentMutable(deliverable);
    if (typeof input.path !== 'string' || !input.path.trim())
      throw new BadRequestException('Document path is required');
    const comment = this.text(input.comment ?? '', 4000);
    const project = this.resource(projectId, resourceId).project;
    const projectionRoot = path.join(
      await fs.realpath(this.deliverablesRoot(project.workspacePath)),
      deliverableId,
    );
    const ownedProjection =
      project.workspaceLayoutVersion >= 4 &&
      path.dirname(path.resolve(input.path)) === projectionRoot;
    let sourcePath: string;
    if (ownedProjection) {
      sourcePath = await fs.realpath(input.path);
      if (
        path.dirname(sourcePath) !== projectionRoot ||
        sourcePath !== path.resolve(input.path)
      )
        throw new BadRequestException('Invalid document projection');
    } else if (stagedUpload) {
      sourcePath = await fs.realpath(input.path);
      const stagingRoot = path.join(
        await fs.realpath(this.deliverablesRoot(project.workspacePath)),
        '.version-staging',
      );
      const relative = path.relative(stagingRoot, sourcePath).split(path.sep);
      if (
        relative.length !== 2 ||
        relative.some((part) => !part || part === '..') ||
        sourcePath !== path.resolve(input.path)
      )
        throw new BadRequestException('Invalid publication stage');
    } else sourcePath = await this.files.resolveSafePath(input.path);
    if (!trustedOnlyOffice && !stagedUpload && !ownedProjection)
      this.identities.requireWorkspacePath(sourcePath);
    const workspaces = this.db
      .select()
      .from(projectWorkspaces)
      .where(eq(projectWorkspaces.projectId, projectId))
      .all();
    const roots = await Promise.all(
      workspaces.map((workspace) =>
        fs.realpath(workspace.path).catch(() => null),
      ),
    );
    if (!roots.some((root) => root && sourcePath.startsWith(root + path.sep)))
      throw new BadRequestException(
        'Document must belong to a project workspace',
      );
    if (!stagedUpload && !trustedOnlyOffice && !ownedProjection)
      this.files.assertProjectPathMutable(sourcePath);
    let stat = await fs.stat(sourcePath);
    if (!stat.isFile() || stat.size > MAX_FILE)
      throw new BadRequestException('Invalid document file');
    const fileName = path.basename(sourcePath);
    let document = documentId
      ? this.db
          .select()
          .from(documents)
          .where(
            and(
              eq(documents.id, documentId),
              eq(documents.deliverableId, deliverableId),
            ),
          )
          .get()
      : undefined;
    if (documentId && !document)
      throw new NotFoundException('Document not found');
    if (!document) {
      const duplicate = this.db
        .select()
        .from(documents)
        .where(
          and(
            eq(documents.deliverableId, deliverableId),
            eq(documents.sourcePath, sourcePath),
          ),
        )
        .get();
      if (duplicate)
        throw new ConflictException(
          'This document already belongs to the deliverable',
        );
    } else if (
      sourcePath !== document.sourcePath &&
      !protectedDocuments() &&
      !stagedUpload
    ) {
      throw new BadRequestException(
        'A document version must use the document source path',
      );
    } else if (
      input.expectedVersion !== document.currentVersionNumber ||
      document.deletedAt !== null
    ) {
      throw new ConflictException('Document changed. Reload before saving.');
    }
    const digest = await this.hash(sourcePath);
    const latest = document
      ? this.db
          .select()
          .from(documentVersions)
          .where(eq(documentVersions.documentId, document.id))
          .orderBy(desc(documentVersions.number))
          .get()
      : undefined;
    if (latest?.sha256 === digest.sha256)
      throw new ConflictException('Document content has not changed');
    const id = document?.id ?? randomUUID();
    let replacedProjection = false;
    let projectionPath: string | undefined;
    let newProjectionPath: string | undefined;
    let folder: string | undefined;
    try {
      if (protectedDocuments() || stagedUpload) {
        if (document && fileName !== document.name)
          throw new BadRequestException(
            'A document version must keep its document name',
          );
        if (
          !document &&
          this.db
            .select()
            .from(documents)
            .where(
              and(
                eq(documents.deliverableId, deliverableId),
                eq(documents.name, fileName),
              ),
            )
            .get()
        )
          throw new ConflictException(
            'Choose the existing document when publishing a new version',
          );
        const projectionFolder = await this.directory(projectId, [
          'livrables',
          deliverableId,
        ]);
        const target =
          document?.sourcePath ?? path.join(projectionFolder, fileName);
        if (sourcePath !== target) {
          if (this.blockingOnlyOfficeSession(deliverableId))
            throw new ConflictException(
              'Close the document editor before publishing',
            );
          if (
            document &&
            latest &&
            (await this.hash(target)).sha256 !== latest.sha256
          )
            throw new ConflictException(
              'Save pending document changes as a version before replacing the retained source',
            );
          this.beforeGitChange?.(projectId, resourceId);
          beforeCommit?.();
          projectionPath = target;
          replacedProjection = Boolean(document);
          try {
            await fs.copyFile(
              sourcePath,
              target,
              document ? 0 : constants.COPYFILE_EXCL,
            );
          } catch (error) {
            if (!document && (error as NodeJS.ErrnoException).code === 'EEXIST')
              throw new ConflictException(
                'A file with this name already exists in the deliverable; it was not overwritten',
              );
            throw error;
          }
          if (!document) newProjectionPath = target;
          if ((await this.hash(target)).sha256 !== digest.sha256) {
            if (document && latest)
              await fs.copyFile(latest.snapshotPath, target);
            throw new ConflictException(
              'Draft changed while saving its version',
            );
          }
          sourcePath = target;
          stat = await fs.stat(sourcePath);
        }
      }
      const versionId = randomUUID();
      const number = (latest?.number ?? 0) + 1;
      folder = await this.directory(projectId, [
        PROJECT_SYSTEM_DIRECTORY,
        'history',
        'deliverables',
        deliverableId,
        'documents',
        id,
        versionId,
      ]);
      const snapshotPath = path.join(folder, fileName);
      await fs.copyFile(sourcePath, snapshotPath, constants.COPYFILE_EXCL);
      const after = await fs.stat(sourcePath);
      if (
        after.size !== stat.size ||
        after.mtimeMs !== stat.mtimeMs ||
        (await this.hash(snapshotPath)).sha256 !== digest.sha256
      ) {
        await fs.rm(folder, { recursive: true, force: true });
        throw new ConflictException(
          'Document changed while its version was created',
        );
      }
      this.documentStoragePolicy?.(projectId, resourceId, deliverableId);
      this.beforeGitChange?.(projectId, resourceId);
      beforeCommit?.();
      const now = Date.now();
      const saved = this.db.transaction((tx) => {
        if (!document) {
          document = tx
            .insert(documents)
            .values({
              id,
              deliverableId,
              name: fileName,
              format: path.extname(fileName).slice(1).toLowerCase(),
              sourcePath,
              currentVersionNumber: number,
              createdAt: now,
              updatedAt: now,
            })
            .returning()
            .get();
        } else {
          const changed = tx
            .update(documents)
            .set({
              name: fileName,
              format: path.extname(fileName).slice(1).toLowerCase(),
              sourcePath,
              currentVersionNumber: number,
              updatedAt: now,
            })
            .where(
              and(
                eq(documents.id, id),
                eq(documents.currentVersionNumber, latest?.number ?? 0),
              ),
            )
            .run();
          if (!changed.changes)
            throw new ConflictException('Document changed while saving');
        }
        const version = tx
          .insert(documentVersions)
          .values({
            id: versionId,
            documentId: id,
            number,
            fileName,
            sourcePath,
            snapshotPath,
            ...digest,
            authorPersonId: actor.personId,
            authorName: actor.name,
            comment,
            createdAt: now,
          })
          .returning()
          .get();
        const changed = tx
          .update(items)
          .set({
            updatedByName: actor.name,
            ...(deliverable.lifecycleStatus === 'draft'
              ? { lifecycleStatus: 'in_constitution' as const }
              : {}),
            ...(deliverable.status === 'validated'
              ? { status: 'in_progress' }
              : {}),
            version: deliverable.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(items.id, deliverableId),
              eq(items.version, deliverable.version),
            ),
          )
          .run();
        if (!changed.changes)
          throw new ConflictException('Deliverable changed while saving');
        if (deliverable.lifecycleStatus === 'draft') {
          tx.insert(lifecycleEvents)
            .values({
              id: randomUUID(),
              deliverableId,
              fromStatus: 'draft',
              toStatus: 'in_constitution',
              actorPersonId: actor.personId,
              actorName: actor.name,
              createdAt: now,
            })
            .run();
        }
        return { document, version };
      });
      try {
        this.onGitChange?.(projectId, resourceId);
        this.onDocumentVersion?.(projectId, resourceId, deliverableId, id);
      } catch {
        new Logger(DeliverablesService.name).warn(
          'Document saved, but automatic label classification could not be scheduled',
        );
      }
      return saved;
    } catch (error) {
      if (folder) await fs.rm(folder, { recursive: true, force: true });
      if (replacedProjection && latest && projectionPath)
        await fs.copyFile(latest.snapshotPath, projectionPath);
      if (newProjectionPath) await fs.unlink(newProjectionPath);
      throw error;
    }
  }

  async captureOnlyOfficeVersion(
    sourcePath: string,
    actor: DeliverableDocumentActor,
    metadata: OnlyOfficeVersionMetadata,
  ) {
    sourcePath = registeredDocumentPath(this.db, sourcePath);
    const linked = this.db
      .select({
        document: documents,
        deliverable: items,
        resource: projectResources,
      })
      .from(documents)
      .innerJoin(items, eq(documents.deliverableId, items.id))
      .innerJoin(projectResources, eq(items.resourceId, projectResources.id))
      .where(eq(documents.sourcePath, sourcePath))
      .get();
    if (!linked || linked.document.deletedAt !== null) return null;
    try {
      const created = await this.addDocumentVersion(
        linked.resource.projectId,
        linked.resource.id,
        linked.deliverable.id,
        {
          path: sourcePath,
          comment: 'Enregistrement OnlyOffice',
          expectedVersion: linked.document.currentVersionNumber,
        },
        actor,
        linked.document.id,
        true,
      );
      this.db
        .update(documentVersions)
        .set({
          onlyofficeKey: metadata.key,
          onlyofficeChanges: metadata.changes,
          onlyofficeServerVersion: metadata.serverVersion,
        })
        .where(eq(documentVersions.id, created.version.id))
        .run();
      return created;
    } catch (error) {
      if (
        error instanceof ConflictException &&
        error.message === 'Document content has not changed'
      )
        return null;
      throw error;
    }
  }

  attachOnlyOfficeChanges(versionId: string, changesPath: string) {
    this.db
      .update(documentVersions)
      .set({ onlyofficeChangesPath: changesPath })
      .where(eq(documentVersions.id, versionId))
      .run();
  }

  onlyOfficeHistory(sourcePath: string) {
    sourcePath = registeredDocumentPath(this.db, sourcePath);
    const document = this.db
      .select()
      .from(documents)
      .where(eq(documents.sourcePath, sourcePath))
      .get();
    if (!document) return null;
    return {
      document,
      versions: this.db
        .select()
        .from(documentVersions)
        .where(eq(documentVersions.documentId, document.id))
        .orderBy(documentVersions.number)
        .all(),
    };
  }

  onlyOfficeAccess(sourcePath: string) {
    sourcePath = registeredDocumentPath(this.db, sourcePath);
    const linked = this.db
      .select({ document: documents, deliverable: items })
      .from(documents)
      .innerJoin(items, eq(documents.deliverableId, items.id))
      .where(eq(documents.sourcePath, sourcePath))
      .get();
    if (!linked || linked.document.deletedAt !== null) return null;
    return {
      editable:
        linked.deliverable.lifecycleStatus === 'draft' ||
        linked.deliverable.lifecycleStatus === 'in_constitution',
      lifecycleStatus: linked.deliverable.lifecycleStatus,
    };
  }

  updateOnlyOfficeSession(sourcePath: string, state: OnlyOfficeSessionState) {
    sourcePath = registeredDocumentPath(this.db, sourcePath);
    if (state === 'saved') {
      this.onlyOfficeSessions.delete(sourcePath);
      return;
    }
    this.onlyOfficeSessions.set(sourcePath, { state, updatedAt: Date.now() });
  }

  private blockingOnlyOfficeSession(deliverableId: string) {
    const paths = this.db
      .select({ sourcePath: documents.sourcePath })
      .from(documents)
      .where(
        and(
          eq(documents.deliverableId, deliverableId),
          sql`${documents.deletedAt} is null`,
        ),
      )
      .all();
    for (const { sourcePath } of paths) {
      const session = this.onlyOfficeSessions.get(sourcePath);
      if (session) return session;
    }
    return null;
  }

  async renameDocument(
    projectId: string,
    resourceId: string,
    deliverableId: string,
    documentId: string,
    input: {
      name?: unknown;
      expectedName?: unknown;
      expectedVersion?: unknown;
    },
  ) {
    return this.serializeDocumentWrite(deliverableId, async () => {
      const deliverable = this.get(projectId, resourceId, deliverableId);
      this.requireDocumentMutable(deliverable);
      const document = this.db
        .select()
        .from(documents)
        .where(
          and(
            eq(documents.id, documentId),
            eq(documents.deliverableId, deliverableId),
          ),
        )
        .get();
      if (!document || document.deletedAt !== null)
        throw new NotFoundException('Document not found');
      if (
        input.expectedVersion !== document.currentVersionNumber ||
        input.expectedName !== document.name
      )
        throw new ConflictException(
          'Document changed. Reload before renaming.',
        );
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (
        !name ||
        Buffer.byteLength(name) > 255 ||
        /[\\/]/.test(name) ||
        Array.from(name).some(
          (character) =>
            character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
        ) ||
        ['.', '..'].includes(name) ||
        name.endsWith('.')
      )
        throw new BadRequestException('Invalid document name');
      if (
        path.extname(name).toLowerCase() !==
        path.extname(document.name).toLowerCase()
      )
        throw new BadRequestException('Keep the document file extension');
      if (name === document.name)
        return {
          oldPath: document.sourcePath,
          newPath: document.sourcePath,
          previousFileRetained: false,
        };
      if (this.blockingOnlyOfficeSession(deliverableId))
        throw new ConflictException(
          'Close the document editor before renaming',
        );
      const source = await this.files.resolveSafePath(document.sourcePath);
      const managedProjection =
        this.resource(projectId, resourceId).project.workspaceLayoutVersion >=
          4 &&
        path.dirname(source) ===
          path.join(
            this.deliverablesRoot(
              this.resource(projectId, resourceId).project.workspacePath,
            ),
            deliverableId,
          );
      if (!managedProjection) {
        this.identities.requireWorkspacePath(source);
        this.files.assertProjectPathMutable(source);
      }
      const workspacePaths = this.db
        .select()
        .from(projectWorkspaces)
        .where(eq(projectWorkspaces.projectId, projectId))
        .all()
        .map((workspace) => workspace.path);
      const roots = await Promise.all(
        workspacePaths.map((workspace) => fs.realpath(workspace)),
      );
      const registeredRoot = [...workspacePaths, ...roots].find((candidate) =>
        document.sourcePath.startsWith(candidate + path.sep),
      );
      if (!registeredRoot)
        throw new BadRequestException(
          'Document must belong to a project workspace',
        );
      await regularPath(registeredRoot, document.sourcePath);
      const root = roots.find((candidate) =>
        source.startsWith(candidate + path.sep),
      );
      if (!root)
        throw new BadRequestException(
          'Document must belong to a project workspace',
        );
      const target = path.join(path.dirname(source), name);
      if (!managedProjection) this.files.assertProjectPathMutable(target);
      if (
        this.db
          .select()
          .from(documents)
          .all()
          .some(
            (other) =>
              other.id !== document.id &&
              (other.sourcePath === target ||
                other.previousSourcePaths.includes(target) ||
                (other.deliverableId === deliverableId && other.name === name)),
          )
      )
        throw new ConflictException('A document already reserves this name');
      const before = await regularPath(root, source);
      const digest = await this.hash(source);
      let copied = false;
      let committed = false;
      try {
        try {
          await fs.copyFile(source, target, constants.COPYFILE_EXCL);
          copied = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST')
            throw new ConflictException('A file already exists with this name');
          throw error;
        }
        const after = await regularPath(root, source);
        await regularPath(root, target);
        if (
          before.ino !== after.ino ||
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs ||
          (await this.hash(source)).sha256 !== digest.sha256 ||
          (await this.hash(target)).sha256 !== digest.sha256
        )
          throw new ConflictException('Document changed during rename');
        this.beforeGitChange?.(projectId, resourceId);
        const actor = this.actor();
        const now = Date.now();
        this.db.transaction((tx) => {
          const changed = tx
            .update(documents)
            .set({
              name,
              sourcePath: target,
              previousSourcePaths: [
                ...new Set([
                  ...document.previousSourcePaths,
                  document.sourcePath,
                  source,
                ]),
              ].filter((former) => former !== target),
              updatedAt: now,
            })
            .where(
              and(
                eq(documents.id, documentId),
                eq(documents.name, document.name),
                eq(documents.sourcePath, document.sourcePath),
                eq(
                  documents.currentVersionNumber,
                  document.currentVersionNumber,
                ),
              ),
            )
            .run();
          if (changed.changes !== 1)
            throw new ConflictException('Document changed during rename');
          const updated = tx
            .update(items)
            .set({
              updatedAt: now,
              updatedByName: actor.name,
              version: deliverable.version + 1,
            })
            .where(
              and(
                eq(items.id, deliverableId),
                eq(items.version, deliverable.version),
              ),
            )
            .run();
          if (updated.changes !== 1)
            throw new ConflictException('Deliverable changed during rename');
          tx.insert(projectActivity)
            .values({
              id: randomUUID(),
              projectId,
              entityType: 'deliverable_history',
              entityId: deliverableId,
              action: 'deliverable_document_renamed',
              label: name,
              details: { documentId, before: document.name, after: name },
              actorPersonId: actor.personId,
              actorName: actor.name,
              createdAt: now,
            })
            .run();
        });
        committed = true;
        let previousFileRetained = false;
        try {
          await retireProjection(root, source, target, digest.sha256);
        } catch {
          previousFileRetained = true;
        }
        this.onGitChange?.(projectId, resourceId);
        this.onDocumentVersion?.(
          projectId,
          resourceId,
          deliverableId,
          documentId,
        );
        return {
          oldPath: document.sourcePath,
          newPath: target,
          previousFileRetained,
        };
      } catch (error) {
        // A failed commit never removes the original or an unrelated destination.
        if (copied && !committed)
          await retireProjection(root, target, source, digest.sha256).catch(
            () => {},
          );
        throw error;
      }
    });
  }

  setDocumentDeleted(
    projectId: string,
    resourceId: string,
    deliverableId: string,
    documentId: string,
    expectedVersion: unknown,
    deleted: boolean,
  ) {
    const deliverable = this.get(projectId, resourceId, deliverableId);
    this.requireDocumentMutable(deliverable);
    if (deleted && this.blockingOnlyOfficeSession(deliverableId))
      throw new ConflictException(
        'Close the document editor before removing it',
      );
    if (!Number.isSafeInteger(expectedVersion))
      throw new BadRequestException('Invalid document version');
    const document = this.db
      .select()
      .from(documents)
      .where(
        and(
          eq(documents.id, documentId),
          eq(documents.deliverableId, deliverableId),
        ),
      )
      .get();
    if (!document) throw new NotFoundException('Document not found');
    if (document.currentVersionNumber !== expectedVersion)
      throw new ConflictException('Document changed. Reload before saving.');
    if ((document.deletedAt !== null) === deleted) return { ok: true };
    this.beforeGitChange?.(projectId, resourceId);
    const now = Date.now();
    const actor = this.actor();
    this.db.transaction((tx) => {
      tx.update(documents)
        .set({ deletedAt: deleted ? now : null, updatedAt: now })
        .where(eq(documents.id, documentId))
        .run();
      tx.update(items)
        .set({
          updatedByName: this.actor().name,
          updatedAt: now,
          version: sql`${items.version} + 1`,
        })
        .where(eq(items.id, deliverableId))
        .run();
      tx.insert(projectActivity)
        .values({
          id: randomUUID(),
          projectId,
          entityType: 'deliverable_history',
          entityId: deliverableId,
          action: deleted
            ? 'deliverable_document_deleted'
            : 'deliverable_document_restored',
          label: document.name,
          details: { documentId },
          actorPersonId: actor.personId,
          actorName: actor.name,
          createdAt: now,
        })
        .run();
    });
    this.onGitChange?.(projectId, resourceId);
    return { ok: true };
  }

  private getDocument(deliverableId: string, documentId: string) {
    const document = this.db
      .select()
      .from(documents)
      .where(
        and(
          eq(documents.id, documentId),
          eq(documents.deliverableId, deliverableId),
        ),
      )
      .get();
    if (!document) throw new NotFoundException('Document not found');
    return document;
  }

  private getDocumentVersion(documentId: string, versionId: string) {
    const version = this.db
      .select()
      .from(documentVersions)
      .where(
        and(
          eq(documentVersions.id, versionId),
          eq(documentVersions.documentId, documentId),
        ),
      )
      .get();
    if (!version) throw new NotFoundException('Document version not found');
    return version;
  }

  async documentVersionFile(
    projectId: string,
    resourceId: string,
    deliverableId: string,
    documentId: string,
    versionId: string,
  ) {
    this.get(projectId, resourceId, deliverableId);
    const document = this.getDocument(deliverableId, documentId);
    const version = this.getDocumentVersion(documentId, versionId);
    const folder = await this.directory(
      projectId,
      [
        PROJECT_SYSTEM_DIRECTORY,
        'history',
        'deliverables',
        deliverableId,
        'documents',
        documentId,
        versionId,
      ],
      false,
    );
    const resolved = await fs.realpath(version.snapshotPath);
    if (
      path.dirname(resolved) !== (await fs.realpath(folder)) ||
      (await fs.lstat(version.snapshotPath)).isSymbolicLink()
    )
      throw new ConflictException('Invalid document version file');
    const actual = await this.hash(resolved);
    if (actual.sha256 !== version.sha256 || actual.size !== version.size)
      throw new ConflictException('Document version file was modified');
    return { document, version, path: resolved };
  }

  async restoreDocumentVersion(
    projectId: string,
    resourceId: string,
    deliverableId: string,
    documentId: string,
    versionId: string,
    input: { expectedVersion?: unknown; comment?: unknown },
    actor: DeliverableDocumentActor,
  ) {
    return this.serializeDocumentWrite(deliverableId, () =>
      this.restoreDocumentVersionUnlocked(
        projectId,
        resourceId,
        deliverableId,
        documentId,
        versionId,
        input,
        actor,
      ),
    );
  }
  private async restoreDocumentVersionUnlocked(
    projectId: string,
    resourceId: string,
    deliverableId: string,
    documentId: string,
    versionId: string,
    input: { expectedVersion?: unknown; comment?: unknown },
    actor: DeliverableDocumentActor,
  ) {
    const deliverable = this.get(projectId, resourceId, deliverableId);
    this.requireDocumentMutable(deliverable);
    const document = this.getDocument(deliverableId, documentId);
    if (
      !Number.isSafeInteger(input.expectedVersion) ||
      input.expectedVersion !== document.currentVersionNumber ||
      document.deletedAt !== null
    )
      throw new ConflictException('Document changed. Reload before restoring.');
    const historical = await this.documentVersionFile(
      projectId,
      resourceId,
      deliverableId,
      documentId,
      versionId,
    );
    await fs.copyFile(historical.path, document.sourcePath);
    const result = await this.addDocumentVersionUnlocked(
      projectId,
      resourceId,
      deliverableId,
      {
        path: document.sourcePath,
        expectedVersion: document.currentVersionNumber,
        comment:
          input.comment ??
          `Restauration de la version ${historical.version.number}`,
      },
      actor,
      documentId,
    );
    this.db
      .update(documentVersions)
      .set({ restoredFromVersionId: versionId })
      .where(eq(documentVersions.id, result.version.id))
      .run();
    return result;
  }
  private getVersion(id: string, versionId: string) {
    const version = this.db
      .select()
      .from(versions)
      .where(and(eq(versions.id, versionId), eq(versions.deliverableId, id)))
      .get();
    if (!version) throw new NotFoundException('Deliverable version not found');
    return version;
  }
  async file(
    projectId: string,
    resourceId: string,
    id: string,
    versionId: string,
    index: number,
  ) {
    this.get(projectId, resourceId, id);
    const file = this.getVersion(id, versionId).files[index];
    if (!Number.isSafeInteger(index) || index < 0 || !file)
      throw new NotFoundException('File not found');
    const access = currentAccess();
    if (access && access.identity.role !== 'administrator')
      this.identities.requireWorkspacePath(
        file.sourcePath,
        false,
        access.identity,
      );
    const folder = await this.directory(
      projectId,
      [PROJECT_SYSTEM_DIRECTORY, 'history', 'deliverables', id, versionId],
      false,
    );
    const resolved = await fs.realpath(file.snapshotPath);
    if (
      path.dirname(resolved) !== (await fs.realpath(folder)) ||
      (await fs.lstat(file.snapshotPath)).isSymbolicLink()
    )
      throw new ConflictException('Invalid version file');
    const actual = await this.hash(resolved);
    if (actual.sha256 !== file.sha256 || actual.size !== file.size)
      throw new ConflictException(
        'Version file was modified outside the manager',
      );
    return file;
  }

  private canReadSource(path: string): boolean {
    const access = currentAccess();
    if (!access || access.identity.role === 'administrator') return true;
    try {
      this.identities.requireWorkspacePath(path, false, access.identity);
      return true;
    } catch {
      return false;
    }
  }

  requestValidation(
    projectId: string,
    resourceId: string,
    id: string,
    input: { version: number },
    actor: DeliverableDocumentActor,
  ) {
    const deliverable = this.get(projectId, resourceId, id);
    if (input.version !== deliverable.version)
      throw new ConflictException('Deliverable changed before validation');
    if (!deliverable.validationRequired)
      throw new ConflictException('Validation is not enabled');
    if (
      deliverable.lifecycleStatus !== 'finalized' ||
      !deliverable.currentSnapshotId
    )
      throw new ConflictException(
        'Only a finalized deliverable can be submitted for validation',
      );
    const boardItem = this.board(projectId, resourceId).deliverables.find(
      (entry) => entry.id === id,
    );
    if (!boardItem) throw new NotFoundException('Deliverable not found');
    if (boardItem.validationStatus === 'approved')
      throw new ConflictException('The current snapshot is already approved');
    if (
      boardItem.validations.some((entry) => entry.effectiveStatus === 'pending')
    )
      throw new ConflictException('A validation request is already pending');
    const now = Date.now();
    const snapshotId = deliverable.currentSnapshotId;
    const validationId = randomUUID();
    return this.db.transaction((tx) => {
      let taskId: string | null = null;
      if (deliverable.primaryTaskId) {
        const parent = tx
          .select()
          .from(projectTasks)
          .where(eq(projectTasks.id, deliverable.primaryTaskId))
          .get();
        if (parent) {
          taskId = randomUUID();
          const siblings = tx
            .select({ position: projectTasks.position })
            .from(projectTasks)
            .where(eq(projectTasks.statusId, parent.statusId))
            .all();
          tx.insert(projectTasks)
            .values({
              id: taskId,
              resourceId: parent.resourceId,
              statusId: parent.statusId,
              title: `Valider le livrable : ${deliverable.title}`,
              description: `Vérifier l’instantané ${snapshotId} selon les critères du livrable.`,
              priority: parent.priority,
              parentTaskId: parent.id,
              assigneeId: null,
              subtaskStatus: 'todo',
              workspacePath: parent.workspacePath,
              executionMode: 'manual',
              agentState: 'manual',
              estimateMinutes: 0,
              progress: 0,
              startAt: null,
              dueAt: deliverable.dueAt,
              validationCriteria: deliverable.criteria,
              labels: [],
              linkedThreadId: null,
              linkedSimpleChatId: null,
              linkedFilePath: null,
              position:
                Math.max(-1, ...siblings.map((row) => row.position)) + 1,
              createdAt: now,
              updatedAt: now,
            })
            .run();
        }
      }
      const validation = tx
        .insert(validations)
        .values({
          id: validationId,
          deliverableId: id,
          snapshotId,
          taskId,
          requestedByPersonId: actor.personId,
          requestedByName: actor.name,
          requestedAt: now,
        })
        .returning()
        .get();
      const changed = tx
        .update(items)
        .set({
          updatedByName: actor.name,
          status: 'review',
          validationStatus: 'pending',
          version: deliverable.version + 1,
          updatedAt: now,
        })
        .where(and(eq(items.id, id), eq(items.version, deliverable.version)))
        .run();
      if (!changed.changes)
        throw new ConflictException(
          'Deliverable changed during validation request',
        );
      return validation;
    });
  }

  setValidationRequirement(
    projectId: string,
    resourceId: string,
    id: string,
    input: { required?: unknown; reason?: unknown; version?: unknown },
    actor: DeliverableDocumentActor,
  ) {
    const deliverable = this.get(projectId, resourceId, id);
    if (input.version !== deliverable.version)
      throw new ConflictException('Deliverable changed. Reload before saving.');
    if (typeof input.required !== 'boolean')
      throw new BadRequestException('Validation requirement is invalid');
    // Keep the runtime validation result in a local primitive. TypeScript does
    // not preserve property narrowing through the transaction callback because
    // the input object could theoretically be mutated before it runs.
    const required = input.required;
    if (required === deliverable.validationRequired) return deliverable;
    const pending = this.db
      .select()
      .from(validations)
      .where(
        and(
          eq(validations.deliverableId, id),
          eq(validations.status, 'pending'),
        ),
      )
      .get();
    if (!required && pending)
      throw new ConflictException(
        'Cancel the pending validation request before disabling validation',
      );
    const reason = this.text(input.reason ?? '', 4_000);
    if (!required && !reason.trim())
      throw new BadRequestException(
        'A reason is required to disable validation',
      );
    const now = Date.now();
    return this.db.transaction((tx) => {
      const changed = tx
        .update(items)
        .set({
          updatedByName: actor.name,
          validationRequired: required,
          validationStatus: 'not_required',
          version: deliverable.version + 1,
          updatedAt: now,
        })
        .where(and(eq(items.id, id), eq(items.version, deliverable.version)))
        .returning()
        .get();
      if (!changed)
        throw new ConflictException(
          'Deliverable changed while updating validation',
        );
      tx.insert(validationEvents)
        .values({
          id: randomUUID(),
          deliverableId: id,
          action: required ? 'enabled' : 'disabled',
          reason: reason || null,
          actorPersonId: actor.personId,
          actorName: actor.name,
          createdAt: now,
        })
        .run();
      return changed;
    });
  }

  cancelValidation(
    projectId: string,
    resourceId: string,
    id: string,
    validationId: string,
    input: { reason?: unknown; version?: unknown },
    actor: DeliverableDocumentActor,
  ) {
    const deliverable = this.get(projectId, resourceId, id);
    if (input.version !== deliverable.version)
      throw new ConflictException('Deliverable changed before cancellation');
    const reason = this.text(input.reason ?? '', 4_000, true);
    const validation = this.db
      .select()
      .from(validations)
      .where(
        and(
          eq(validations.id, validationId),
          eq(validations.deliverableId, id),
        ),
      )
      .get();
    if (!validation || validation.status !== 'pending')
      throw new ConflictException('Validation request is no longer pending');
    const now = Date.now();
    return this.db.transaction((tx) => {
      tx.update(validations)
        .set({
          status: 'cancelled',
          decidedByPersonId: actor.personId,
          decidedByName: actor.name,
          decisionComment: reason,
          decidedAt: now,
        })
        .where(eq(validations.id, validationId))
        .run();
      if (validation.taskId)
        tx.update(projectTasks)
          .set({ subtaskStatus: 'cancelled', updatedAt: now })
          .where(eq(projectTasks.id, validation.taskId))
          .run();
      tx.insert(validationEvents)
        .values({
          id: randomUUID(),
          deliverableId: id,
          action: 'cancelled',
          validationId,
          reason,
          actorPersonId: actor.personId,
          actorName: actor.name,
          createdAt: now,
        })
        .run();
      const changed = tx
        .update(items)
        .set({
          updatedByName: actor.name,
          validationStatus: 'not_required',
          status: 'in_progress',
          version: deliverable.version + 1,
          updatedAt: now,
        })
        .where(and(eq(items.id, id), eq(items.version, deliverable.version)))
        .run();
      if (!changed.changes)
        throw new ConflictException(
          'Deliverable changed during validation cancellation',
        );
      return tx
        .select()
        .from(validations)
        .where(eq(validations.id, validationId))
        .get();
    });
  }

  decideValidation(
    projectId: string,
    resourceId: string,
    id: string,
    validationId: string,
    input: { action: 'approve' | 'reject'; comment?: unknown; version: number },
    actor: DeliverableDocumentActor,
  ) {
    const deliverable = this.get(projectId, resourceId, id);
    if (input.version !== deliverable.version)
      throw new ConflictException('Deliverable changed before the decision');
    const validation = this.db
      .select()
      .from(validations)
      .where(
        and(
          eq(validations.id, validationId),
          eq(validations.deliverableId, id),
        ),
      )
      .get();
    if (!validation || validation.status !== 'pending')
      throw new ConflictException('Validation request is no longer pending');
    if (!['approve', 'reject'].includes(input.action))
      throw new BadRequestException('Invalid validation decision');
    const comment = this.text(input.comment ?? '', 4_000);
    if (input.action === 'reject' && !comment.trim())
      throw new BadRequestException('A rejection reason is required');
    const board = this.board(projectId, resourceId);
    const effective = board.deliverables
      .find((entry) => entry.id === id)
      ?.validations.find((entry) => entry.id === validationId)?.effectiveStatus;
    if (effective === 'outdated')
      throw new ConflictException('The submitted snapshot is outdated');
    if (deliverable.lifecycleStatus !== 'finalized')
      throw new ConflictException(
        'The deliverable must be finalized before a validation decision',
      );
    const now = Date.now();
    return this.db.transaction((tx) => {
      tx.update(validations)
        .set({
          status: input.action === 'approve' ? 'approved' : 'rejected',
          decidedByPersonId: actor.personId,
          decidedByName: actor.name,
          decisionComment: comment,
          decidedAt: now,
        })
        .where(eq(validations.id, validationId))
        .run();
      if (validation.taskId)
        tx.update(projectTasks)
          .set({
            subtaskStatus: input.action === 'approve' ? 'done' : 'todo',
            progress: input.action === 'approve' ? 100 : 0,
            updatedAt: now,
          })
          .where(eq(projectTasks.id, validation.taskId))
          .run();
      const changed = tx
        .update(items)
        .set({
          updatedByName: actor.name,
          status: input.action === 'approve' ? 'validated' : 'in_progress',
          validationStatus:
            input.action === 'approve' ? 'approved' : 'rejected',
          ...(input.action === 'approve'
            ? { lastApprovedSnapshotId: validation.snapshotId }
            : {}),
          version: deliverable.version + 1,
          updatedAt: now,
        })
        .where(and(eq(items.id, id), eq(items.version, deliverable.version)))
        .run();
      if (!changed.changes)
        throw new ConflictException('Deliverable changed during the decision');
      return tx
        .select()
        .from(validations)
        .where(eq(validations.id, validationId))
        .get();
    });
  }

  async review(
    projectId: string,
    resourceId: string,
    id: string,
    versionId: string,
    input: { action: 'validate' | 'reject'; version: number },
    reviewer: string,
  ) {
    const current = this.get(projectId, resourceId, id),
      version = this.getVersion(id, versionId);
    if (
      input.version !== current.version ||
      !['validate', 'reject'].includes(input.action)
    )
      throw new ConflictException('Invalid or outdated version review');
    if (input.action === 'validate')
      for (let index = 0; index < version.files.length; index++)
        await this.file(projectId, resourceId, id, versionId, index);
    return this.db.transaction((tx) => {
      if (
        !tx
          .update(items)
          .set({
            updatedByName: this.actor().name,
            status: input.action === 'validate' ? 'validated' : 'in_progress',
            ...(input.action === 'validate'
              ? { validatedVersionId: versionId }
              : {}),
            version: current.version + 1,
            updatedAt: Date.now(),
          })
          .where(and(eq(items.id, id), eq(items.version, current.version)))
          .run().changes
      )
        throw new ConflictException('Deliverable changed during review');
      if (version.status === 'validated' && input.action === 'reject')
        throw new ConflictException('A validated version cannot be rejected');
      tx.update(versions)
        .set({
          status: input.action === 'validate' ? 'validated' : 'rejected',
          reviewer,
          reviewedAt: Date.now(),
        })
        .where(eq(versions.id, versionId))
        .run();
      return this.get(projectId, resourceId, id);
    });
  }
  private deliverablesRoot(root: string) {
    const project = this.db
      .select()
      .from(projects)
      .where(eq(projects.workspacePath, root))
      .get();
    return projectDeliverablesPath(root, project?.workspaceLayoutVersion ?? 4);
  }
}
