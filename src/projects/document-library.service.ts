import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { readFile, realpath, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';
import { DRIZZLE_DB, type AppDatabase } from '../database/database.constants';
import {
  projects,
  projectResources,
  projectDeliverables,
  projectAgentThreads,
} from '../database/schema';
import {
  currentAccess,
  requireExecutionAccess,
  requireProjectAccess,
  requireThreadAccess,
} from '../auth/access-context';
import {
  DocumentLibraryStore,
  libraryEntry,
  libraryFileName,
  type DocumentLibrary,
} from '../deliverables/document-library';
import {
  digest,
  readGitFile,
  writeGitFile,
  relativeGitDirectory,
  gitChild,
} from '../deliverables/git-deliverables-format';
import { DeliverablesService } from '../deliverables/deliverables.service';
import { DocumentOrganizationService } from '../deliverables/document-organization.service';
import { WorkspaceCopiesService } from './workspace-copies.service';
import { WorkspaceGitService } from './workspace-git.service';
import { workAgentId } from './git-copy-ownership';
import {
  GitMutationGateService,
  type AgentGitScope,
} from '../threads/git-mutation-gate.service';
import { projectSystemPath } from './workspace-structure';

const scopeSchema = z.object({
  agentThreadId: z.string().min(1),
  copyId: z.string().min(1).nullable().default(null),
});
const revision = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .nullable();
export const documentLibraryCommandSchema = scopeSchema
  .extend({
    revision,
    action: z.enum([
      'initialize',
      'create',
      'update',
      'write',
      'approve',
      'import',
      'linkTask',
    ]),
    directory: z.string().optional(),
    entryId: z.string().optional(),
    title: z.string().optional(),
    kind: z.enum(['folder', 'deliverable']).optional(),
    goal: z.string().optional(),
    labels: z.array(z.string()).optional(),
    fileLabels: z.record(z.string(), z.array(z.string())).optional(),
    fileName: z.string().optional(),
    comment: z.string().max(4000).optional(),
    content: z
      .string()
      .max(28 * 1024 * 1024)
      .optional(),
    expectedHash: revision.optional(),
    boardId: z.string().optional(),
    primaryTaskId: z.string().nullable().optional(),
    expectedBusinessVersion: z.number().int().optional(),
    deliverableId: z.string().optional(),
    hash: z.string().optional(),
  })
  .strict();

@Injectable()
export class DocumentLibraryService {
  private readonly writes = new Set<string>();
  private readonly stores = new Map<string, DocumentLibraryStore>();
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: AppDatabase,
    private readonly copies: WorkspaceCopiesService,
    private readonly git: WorkspaceGitService,
    private readonly deliverables: DeliverablesService,
    private readonly organization: DocumentOrganizationService,
    private readonly gate: GitMutationGateService,
  ) {}
  private scope(projectId: string, input: unknown) {
    requireProjectAccess(projectId);
    const parsed = scopeSchema.safeParse(input);
    if (!parsed.success)
      throw new BadRequestException('DOCUMENT_LIBRARY_INVALID_SCOPE');
    const scope = parsed.data;
    requireThreadAccess(scope.agentThreadId);
    const agent = this.db
      .select()
      .from(projectAgentThreads)
      .where(eq(projectAgentThreads.threadId, scope.agentThreadId))
      .get();
    if (!agent || agent.projectId !== projectId)
      throw new NotFoundException('Agent not found');
    const project = this.db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .get();
    if (!project) throw new NotFoundException('Project not found');
    const agentId = workAgentId(this.db, scope.agentThreadId);
    const copies = this.copies
      .list(projectId)
      .filter(
        (copy) =>
          copy.ownerAgentIds.includes(agentId) &&
          copy.sourceType === 'git' &&
          copy.sourceEnabled &&
          copy.state === 'ready',
      );
    if (copies.length > 1) throw new ConflictException('GIT_AGENT_COPY_EXISTS');
    const selected = scope.copyId
      ? copies.find((copy) => copy.id === scope.copyId)
      : null;
    if (scope.copyId && !selected)
      throw new ForbiddenException('DOCUMENT_COPY_NOT_OWNED');
    return { ...scope, project, copies, selected };
  }
  private async store(projectId: string, input: unknown) {
    const scope = this.scope(projectId, input);
    const root = scope.selected
      ? await this.git.directory(projectId, scope.selected.id)
      : await realpath(scope.project.workspacePath);
    let store = this.stores.get(root);
    if (!store) {
      if (this.stores.size >= 20) {
        const oldest = [...this.stores.keys()][0];
        if (oldest) this.stores.delete(oldest);
      }
      store = new DocumentLibraryStore(root);
      this.stores.set(root, store);
    }
    return { ...scope, root, store };
  }
  private business(projectId: string, entryId: string) {
    for (const board of this.db
      .select()
      .from(projectResources)
      .where(eq(projectResources.projectId, projectId))
      .all()
      .filter((resource) => resource.type === 'deliverable_board')) {
      const bindings = z
        .record(z.string(), z.string())
        .parse(board.config.documentEntryBindings ?? {});
      const localId =
        bindings[entryId] ??
        this.db
          .select()
          .from(projectDeliverables)
          .where(eq(projectDeliverables.resourceId, board.id))
          .all()
          .find(
            (item) =>
              `legacy-${digest(JSON.stringify([projectId, board.id, item.id])).slice(0, 32)}` ===
              entryId,
          )?.id;
      if (
        !localId ||
        !this.db
          .select()
          .from(projectDeliverables)
          .where(eq(projectDeliverables.id, localId))
          .get()
      )
        continue;
      const item = this.deliverables.get(projectId, board.id, localId);
      return {
        boardId: board.id,
        id: item.id,
        version: item.version,
        primaryTaskId: item.primaryTaskId,
        taskIds: item.taskIds,
      };
    }
    return null;
  }
  private mutateScope<T>(operation: () => Promise<T>, scope: AgentGitScope) {
    const thread = currentAccess()?.localAgentThreadId;
    return thread
      ? this.gate.mutateFromAgent(thread, operation, scope)
      : this.gate.mutate(operation, scope);
  }
  readableEntry(projectId: string, entryId: string) {
    try {
      this.business(projectId, entryId);
      return true;
    } catch (error) {
      if (
        error instanceof NotFoundException ||
        error instanceof ForbiddenException
      )
        return false;
      throw error;
    }
  }
  async read(projectId: string, input: unknown) {
    const context = await this.store(projectId, input);
    const { library, revision } = await context.store.read();
    const entries: (Awaited<ReturnType<DocumentLibraryStore['inspect']>> & {
      business: ReturnType<DocumentLibraryService['business']>;
    })[] = [];
    for (const entry of library.entries) {
      if (!this.readableEntry(projectId, entry.id)) continue;
      const inspected = {
        ...(await context.store.inspect(library, entry)),
        business: this.business(projectId, entry.id),
      };
      const review = await readGitFile(
        this.archive(context),
        `document-reviews/${digest(context.root)}/${entry.id}.json`,
        4096,
      );
      const approved = review
        ? z
            .object({ hash: z.string().regex(/^[a-f0-9]{64}$/) })
            .parse(JSON.parse(review.toString('utf8'))).hash
        : null;
      inspected.validation =
        entry.kind === 'folder'
          ? 'not_required'
          : !approved
            ? 'pending'
            : approved === inspected.hash &&
                inspected.files.every((file) => file.sha256)
              ? 'approved'
              : 'outdated';
      entries.push(inspected);
    }
    return {
      revision,
      directory: library.directory,
      copyId: context.copyId,
      copies: context.copies.map((copy) => ({
        id: copy.id,
        name: copy.name,
        writable: copy.accessMode === 'read_write',
      })),
      writable:
        !context.selected || context.selected.accessMode === 'read_write',
      entries,
    };
  }
  async file(projectId: string, input: unknown, entryId: string, name: string) {
    const { store } = await this.store(projectId, input);
    const { library } = await store.read();
    this.business(projectId, entryId);
    const relative = store.filePath(library, entryId, name);
    const bytes = await readGitFile(store.root, relative);
    if (!bytes) throw new NotFoundException('Document not found');
    return { name, content: bytes.toString('base64'), sha256: digest(bytes) };
  }
  private archive(context: {
    project: { workspacePath: string; workspaceLayoutVersion: number };
  }) {
    return projectSystemPath(
      context.project.workspacePath,
      context.project.workspaceLayoutVersion,
    );
  }
  async history(
    projectId: string,
    input: unknown,
    entryId: string,
    name: string,
  ) {
    const context = await this.store(projectId, input);
    const { library } = await context.store.read();
    context.store.filePath(library, entryId, name);
    const relative = `document-history/${digest(context.root)}/${entryId}/${digest(name)}`;
    const directory = await gitChild(this.archive(context), relative);
    const hashes = await readdir(directory).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [] as string[];
        throw error;
      },
    );
    const entry = library.entries.find((entry) => entry.id === entryId)!;
    return [
      ...new Set([
        ...hashes.filter((hash) => /^[a-f0-9]{64}$/.test(hash)),
        ...(entry.files.find((file) => file.name === name)?.versions ?? []).map(
          (version) => version.sha256,
        ),
      ]),
    ];
  }
  async historicalFile(
    projectId: string,
    input: unknown,
    entryId: string,
    name: string,
    hash: string,
  ) {
    if (!/^[a-f0-9]{64}$/.test(hash))
      throw new BadRequestException('Invalid history hash');
    const context = await this.store(projectId, input);
    const { library } = await context.store.read();
    context.store.filePath(library, entryId, name);
    const bytes =
      (await readGitFile(
        context.root,
        context.store.versionPath(library, entryId, name, hash),
      )) ??
      (await readGitFile(
        this.archive(context),
        `document-history/${digest(context.root)}/${entryId}/${digest(name)}/${hash}`,
      ));
    if (!bytes || digest(bytes) !== hash)
      throw new NotFoundException('Document revision not found');
    return { name, sha256: hash, content: bytes.toString('base64') };
  }
  async mutate(projectId: string, input: unknown) {
    requireExecutionAccess();
    const parsed = documentLibraryCommandSchema.safeParse(input);
    if (!parsed.success)
      throw new BadRequestException('DOCUMENT_LIBRARY_INVALID_REQUEST');
    const command = parsed.data;
    const context = await this.store(projectId, command);
    if (context.selected?.accessMode === 'read_only')
      throw new ForbiddenException('DOCUMENT_LIBRARY_READ_ONLY');
    const key = context.root;
    if (this.writes.has(key))
      throw new ConflictException('DOCUMENT_LIBRARY_BUSY');
    this.writes.add(key);
    try {
      await this.mutateScope(
        async () => {
          const { library, revision } = await context.store.read();
          context.store.assertRevision(revision, command.revision);
          if (revision === null && command.action !== 'initialize')
            throw new ConflictException('DOCUMENT_LIBRARY_NOT_INITIALIZED');
          if (command.action === 'initialize') {
            if (revision !== null)
              throw new ConflictException(
                'DOCUMENT_LIBRARY_ALREADY_INITIALIZED',
              );
            library.directory = relativeGitDirectory(
              command.directory ?? 'documents-projet',
            );
            // Do not adopt or hide pre-existing files implicitly.
            const directory = await gitChild(context.root, library.directory);
            const existing = await readdir(directory).catch(
              (error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT') return [] as string[];
                throw error;
              },
            );
            if (existing.length)
              throw new ConflictException(
                'DOCUMENT_LIBRARY_DIRECTORY_NOT_EMPTY',
              );
          } else if (command.action === 'create') {
            context.store.add(library, {
              title: command.title!,
              kind: command.kind!,
              goal: command.goal ?? '',
            });
          } else if (command.action === 'import') {
            await this.importLegacy(
              projectId,
              context.store,
              library,
              command.boardId!,
              command.deliverableId!,
            );
          } else {
            const entry = library.entries.find(
              (item) => item.id === command.entryId,
            );
            if (!entry) throw new NotFoundException('Document entry not found');
            const business = this.business(projectId, entry.id);
            if (command.action === 'linkTask') {
              if (
                entry.kind !== 'deliverable' ||
                command.primaryTaskId === undefined
              )
                throw new BadRequestException(
                  'Only deliverables can link tasks',
                );
              const boardId = business?.boardId ?? command.boardId;
              if (!boardId)
                throw new BadRequestException('Deliverable board required');
              const board = this.db
                .select()
                .from(projectResources)
                .where(eq(projectResources.id, boardId))
                .get();
              if (
                !board ||
                board.projectId !== projectId ||
                board.type !== 'deliverable_board'
              )
                throw new NotFoundException('Deliverable board not found');
              if (
                business &&
                business.version !== command.expectedBusinessVersion
              )
                throw new ConflictException('DOCUMENT_LIBRARY_CHANGED');
              const item = business
                ? this.deliverables.get(projectId, boardId, business.id)
                : await this.deliverables.create(projectId, boardId, {
                    title: entry.title,
                    description: entry.goal,
                  });
              this.deliverables.update(projectId, boardId, item.id, {
                primaryTaskId: command.primaryTaskId,
                version: item.version,
              });
              const freshBoard = this.db
                .select()
                .from(projectResources)
                .where(eq(projectResources.id, boardId))
                .get()!;
              this.db
                .update(projectResources)
                .set({
                  config: {
                    ...freshBoard.config,
                    documentEntryBindings: {
                      ...z
                        .record(z.string(), z.string())
                        .parse(freshBoard.config.documentEntryBindings ?? {}),
                      [entry.id]: item.id,
                    },
                  },
                  updatedAt: Date.now(),
                })
                .where(eq(projectResources.id, boardId))
                .run();
            } else if (command.action === 'update') {
              if (
                command.kind === 'folder' &&
                business &&
                (business.primaryTaskId || business.taskIds.length)
              )
                throw new ConflictException('DOCUMENT_FOLDER_HAS_TASKS');
              Object.assign(
                entry,
                libraryEntry.parse({
                  ...entry,
                  title: command.title ?? entry.title,
                  kind: command.kind ?? entry.kind,
                  goal: command.goal ?? entry.goal,
                  labels: command.labels ?? entry.labels,
                  files: (
                    await context.store.inspect(library, entry)
                  ).files.map((file) => ({
                    name: file.name,
                    versions: file.versions,
                    labels: command.fileLabels?.[file.name] ?? file.labels,
                  })),
                }),
              );
            } else if (command.action === 'approve') {
              const current = await context.store.inspect(library, entry);
              if (
                entry.kind !== 'deliverable' ||
                !current.files.length ||
                current.nestedDirectories.length > 0 ||
                current.files.some((file) => !file.sha256) ||
                current.hash !== command.hash
              )
                throw new ConflictException('DOCUMENT_LIBRARY_CHANGED');
              const location = `document-reviews/${digest(context.root)}/${entry.id}.json`;
              const previous = await readGitFile(
                this.archive(context),
                location,
                4096,
              );
              await writeGitFile(
                this.archive(context),
                location,
                Buffer.from(
                  JSON.stringify({
                    hash: current.hash,
                    reviewedAt: Date.now(),
                    reviewer: currentAccess()?.identity.personId ?? null,
                  }),
                ),
                previous ? digest(previous) : null,
              );
              entry.approvedHash = current.hash;
            } else if (command.action === 'write') {
              if (
                command.content === undefined ||
                command.expectedHash === undefined
              )
                throw new BadRequestException(
                  'Document content and expected hash required',
                );
              const name = libraryFileName.parse(command.fileName);
              const bytes = Buffer.from(command.content, 'base64');
              if (
                bytes.length > 20 * 1024 * 1024 ||
                bytes.toString('base64') !== command.content
              )
                throw new BadRequestException('Invalid or oversized document');
              const relative = context.store.filePath(library, entry.id, name);
              const before = await readGitFile(context.root, relative);
              if ((before ? digest(before) : null) !== command.expectedHash)
                throw new ConflictException('DOCUMENT_LIBRARY_CHANGED');
              // Content-addressed revisions survive overwrite and Git reset, outside checkout.
              if (before) {
                const archive = projectSystemPath(
                  context.project.workspacePath,
                  context.project.workspaceLayoutVersion,
                );
                const backup = `document-history/${digest(context.root)}/${entry.id}/${digest(name)}/${digest(before)}`;
                if (!(await readGitFile(archive, backup)))
                  await writeGitFile(archive, backup, before, null);
              }
              await context.store.writeVersion(
                library,
                entry.id,
                name,
                bytes,
                command.expectedHash,
                currentAccess()?.identity.name ?? '',
                command.comment ?? '',
              );
              if (!entry.files.some((file) => file.name === name))
                entry.files.push({ name, labels: [] });
            }
          }
          await context.store.save(library, revision);
        },
        {
          copyPath: context.selected
            ? context.root
            : join(
                context.root,
                (await context.store.read()).library.directory,
              ),
        },
      );
      return this.read(projectId, command);
    } catch (error) {
      if (error instanceof z.ZodError)
        throw new BadRequestException('DOCUMENT_LIBRARY_INVALID_REQUEST');
      throw error;
    } finally {
      this.writes.delete(key);
    }
  }
  private async importLegacy(
    projectId: string,
    store: DocumentLibraryStore,
    library: DocumentLibrary,
    boardId: string,
    id: string,
  ) {
    const item = this.deliverables.get(projectId, boardId, id);
    if (item.confidentiality === 'restricted')
      throw new ConflictException(
        'DOCUMENT_RESTRICTED_EXPORT_REQUIRES_SEPARATE_REVIEW',
      );
    const entryId = `legacy-${digest(JSON.stringify([projectId, boardId, id])).slice(0, 32)}`;
    if (library.entries.some((entry) => entry.id === entryId))
      throw new ConflictException('DOCUMENT_ALREADY_IMPORTED');
    const organization = this.organization.read(projectId, boardId, id);
    const entry = libraryEntry.parse({
      id: entryId,
      title: item.title,
      kind: 'deliverable',
      goal: item.description,
      labels: organization.labels.map((label) => label.name),
      files: [],
    });
    library.entries.push(entry);
    for (const document of this.deliverables
      .documents(projectId, boardId, id)
      .filter((doc) => doc.deletedAt === null)) {
      const version = document.versions.find(
        (version) => version.number === document.currentVersionNumber,
      );
      if (!version) throw new ConflictException('DOCUMENT_VERSION_MISSING');
      const checked = await this.deliverables.documentVersionFile(
        projectId,
        boardId,
        id,
        document.id,
        version.id,
      );
      const bytes = await readFile(checked.path);
      if (digest(bytes) !== version.sha256 || bytes.length !== version.size)
        throw new ConflictException('DOCUMENT_VERSION_CHANGED');
      const name = libraryFileName.parse(document.name);
      const relative = store.filePath(library, entryId, name);
      const existing = await readGitFile(store.root, relative);
      if (existing && digest(existing) !== digest(bytes))
        throw new ConflictException('DOCUMENT_IMPORT_COLLISION');
      if (!existing) await store.write(library, entryId, name, bytes, null);
      const versions = [] as NonNullable<
        import('../deliverables/document-library').DocumentEntry['files'][number]['versions']
      >;
      for (const previous of [...document.versions].sort(
        (a, b) => a.number - b.number,
      )) {
        const source = await this.deliverables.documentVersionFile(
          projectId,
          boardId,
          id,
          document.id,
          previous.id,
        );
        const data = await readFile(source.path);
        if (digest(data) !== previous.sha256)
          throw new ConflictException('DOCUMENT_VERSION_CHANGED');
        await store.retainVersion(library, entryId, name, data);
        versions.push({
          number: previous.number,
          sha256: previous.sha256,
          size: data.length,
          createdAt: previous.createdAt,
          author: previous.authorName,
          comment: previous.comment,
        });
      }
      const labels = organization.assignments[document.id] ?? [];
      entry.files.push({
        name,
        versions,
        labels: organization.labels
          .filter((label) => labels.includes(label.id))
          .map((label) => label.name),
      });
    }
    // Original rows, immutable versions, approvals and task links are never deleted.
  }
}
