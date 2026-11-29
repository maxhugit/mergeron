import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  OnModuleInit,
  NotFoundException,
} from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { basename, join, relative } from 'node:path';
import { readFileSync } from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { z } from 'zod';
import { DRIZZLE_DB, type AppDatabase } from '../database/database.constants';
import {
  projects,
  projectResources,
  projectWorkspaces,
  projectWorkspaceResources,
  projectWorkspaceCopies,
  projectAgentThreads,
} from '../database/schema';
import { currentAccess, requireExecutionAccess } from '../auth/access-context';
import {
  DocumentLibraryService,
  documentLibraryCommandSchema,
} from './document-library.service';
import {
  DocumentLibraryStore,
  libraryEntry,
  libraryFileName,
  type DocumentEntry,
} from '../deliverables/document-library';
import {
  digest,
  gitChild,
  readGitFile,
  writeGitFile,
} from '../deliverables/git-deliverables-format';
import { DeliverablesService } from '../deliverables/deliverables.service';
import { DocumentOrganizationService } from '../deliverables/document-organization.service';
import { WorkspaceCopiesService } from './workspace-copies.service';
import { WorkspaceGitService } from './workspace-git.service';
import {
  GitMutationGateService,
  type AgentGitScope,
} from '../threads/git-mutation-gate.service';
import { projectSystemPath } from './workspace-structure';

type Storage = 'local' | 'git';
type NativeState = Awaited<ReturnType<DocumentLibraryService['read']>>;
type File = NativeState['entries'][number]['files'][number];
export const documentReadIssues = [
  'tooManyFiles',
  'tooDeep',
  'unsafePath',
  'fileLimit',
  'unavailable',
] as const;
type DocumentReadIssue = (typeof documentReadIssues)[number];
const dependencyDirectories = new Set([
  'node_modules',
  'bower_components',
  '__pycache__',
  'site-packages',
]);
export type UnifiedEntry = Omit<NativeState['entries'][number], 'files'> & {
  files: File[];
  storage: Storage;
  available: boolean;
  writable: boolean;
  origin: 'local' | 'git' | 'deliverable' | 'folder';
  readIssue?: DocumentReadIssue;
};
const locationSchema = z.object({
  storage: z.enum(['local', 'git']),
  title: z.string(),
  kind: z.enum(['folder', 'deliverable']),
  goal: z.string(),
  managed: z.boolean().default(true),
  inactive: z.record(z.string(), z.string()).default({}),
});
const locationsSchema = z
  .object({
    version: z.literal(1),
    entries: z.record(z.string(), locationSchema),
  })
  .strict();
type Locations = z.infer<typeof locationsSchema>;
export const unifiedDocumentCommandSchema = documentLibraryCommandSchema
  .extend({
    action: z.enum([
      'create',
      'update',
      'write',
      'approve',
      'linkTask',
      'transfer',
    ]),
    storage: z.enum(['local', 'git']).optional(),
  })
  .strict();

/** One inventory. Storage is selected for an entry; Git bytes belong to exactly one agent copy. */
@Injectable()
export class UnifiedDocumentsService implements OnModuleInit {
  private readonly busy = new Set<string>();
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: AppDatabase,
    private readonly native: DocumentLibraryService,
    private readonly deliverables: DeliverablesService,
    private readonly organization: DocumentOrganizationService,
    private readonly copies: WorkspaceCopiesService,
    private readonly git: WorkspaceGitService,
    private readonly gate: GitMutationGateService,
  ) {}
  onModuleInit() {
    this.deliverables.documentStoragePolicy = (
      projectId,
      boardId,
      deliverableId,
    ) => {
      const project = this.db
        .select()
        .from(projects)
        .where(eq(projects.id, projectId))
        .get();
      if (!project) return;
      const board = this.db
        .select()
        .from(projectResources)
        .where(eq(projectResources.id, boardId))
        .get();
      const bindings = z
        .record(z.string(), z.string())
        .parse(board?.config.documentEntryBindings ?? {});
      const id =
        Object.keys(bindings).find((id) => bindings[id] === deliverableId) ??
        this.legacyId(projectId, boardId, deliverableId);
      let locations: Locations;
      try {
        locations = locationsSchema.parse(
          JSON.parse(
            readFileSync(
              join(
                projectSystemPath(
                  project.workspacePath,
                  project.workspaceLayoutVersion,
                ),
                'document-locations.json',
              ),
              'utf8',
            ),
          ),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      if (locations.entries[id] && locations.entries[id].managed !== false)
        throw new ConflictException('DOCUMENT_USE_UNIFIED_STORAGE');
    };
  }
  private async context(projectId: string, input: unknown) {
    const args = z
      .object({
        agentThreadId: z.string().min(1),
        copyId: z.string().nullable().optional(),
      })
      .parse(input);
    // Reuse project/thread authorization, ownership and the one-copy invariant.
    const local = await this.native.read(projectId, {
      agentThreadId: args.agentThreadId,
    });
    if (local.copies.length > 1)
      throw new ConflictException('GIT_AGENT_COPY_EXISTS');
    const copy = local.copies[0] ?? null;
    if (args.copyId && args.copyId !== copy?.id)
      throw new ForbiddenException('DOCUMENT_COPY_NOT_OWNED');
    const project = this.db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .get()!;
    const root = await realpath(project.workspacePath);
    const archive = projectSystemPath(root, project.workspaceLayoutVersion);
    const bytes = await readGitFile(
      archive,
      'document-locations.json',
      2 * 1024 * 1024,
    );
    const locations: Locations = bytes
      ? locationsSchema.parse(JSON.parse(bytes.toString('utf8')))
      : { version: 1, entries: {} };
    const gitState = copy
      ? await this.native.read(projectId, {
          agentThreadId: args.agentThreadId,
          copyId: copy.id,
        })
      : null;
    const gitRoot = copy ? await this.git.directory(projectId, copy.id) : null;
    const gitAvailable =
      Boolean(copy) ||
      this.copies
        .list(projectId)
        .some((copy) => copy.sourceType === 'git' && copy.sourceEnabled) ||
      this.db
        .select()
        .from(projectWorkspaceResources)
        .where(eq(projectWorkspaceResources.projectId, projectId))
        .all()
        .some((source) => source.type === 'git');
    return {
      projectId,
      agentThreadId: args.agentThreadId,
      project,
      root,
      archive,
      locations,
      locationsHash: bytes ? digest(bytes) : null,
      local,
      copy,
      gitState,
      gitRoot,
      gitAvailable,
    };
  }
  private legacyId(project: string, board: string, item: string) {
    return `legacy-${digest(JSON.stringify([project, board, item])).slice(0, 32)}`;
  }
  private async legacy(
    context: Awaited<ReturnType<UnifiedDocumentsService['context']>>,
  ) {
    const entries: UnifiedEntry[] = [];
    for (const board of this.db
      .select()
      .from(projectResources)
      .where(eq(projectResources.projectId, context.projectId))
      .all()
      .filter(
        (resource) =>
          resource.type === 'deliverable_board' && !resource.config.internal,
      )) {
      for (const item of this.deliverables.board(context.projectId, board.id)
        .deliverables) {
        const binding = z
          .record(z.string(), z.string())
          .parse(board.config.documentEntryBindings ?? {});
        const id =
          Object.keys(binding).find((id) => binding[id] === item.id) ??
          this.legacyId(context.projectId, board.id, item.id);
        const organization = this.organization.read(
          context.projectId,
          board.id,
          item.id,
        );
        const files = item.documents
          .filter((doc) => doc.deletedAt === null)
          .map((doc): File => {
            const current = doc.versions.find(
              (version) => version.number === doc.currentVersionNumber,
            );
            return {
              name: doc.name,
              labels: organization.labels
                .filter((label) =>
                  (organization.assignments[doc.id] ?? []).includes(label.id),
                )
                .map((label) => label.name),
              sha256: current?.sha256 ?? null,
              size: current?.size ?? 0,
              path: doc.sourcePath,
              versions: doc.versions.map((version) => ({
                id: version.id,
                number: version.number,
                sha256: version.sha256,
                size: version.size,
                createdAt: version.createdAt,
                author: version.authorName,
                comment: version.comment,
              })),
              currentVersionNumber: doc.currentVersionNumber,
            };
          });
        entries.push({
          id,
          title: item.title,
          kind: 'deliverable',
          goal: item.description,
          labels: organization.labels.map((label) => label.name),
          approvedHash: null,
          files,
          hash: digest(
            JSON.stringify([
              item.version,
              files.map((file) => [file.name, file.sha256]),
            ]),
          ),
          validation: item.validationStatus,
          nestedDirectories: [],
          business: {
            boardId: board.id,
            id: item.id,
            version: item.version,
            primaryTaskId: item.primaryTaskId,
            taskIds: item.taskIds,
          },
          storage: 'local',
          available: true,
          writable: !['finalized', 'archived'].includes(item.lifecycleStatus),
          origin: 'deliverable',
        });
      }
    }
    const workspaces = this.db
      .select()
      .from(projectWorkspaces)
      .where(eq(projectWorkspaces.projectId, context.projectId))
      .all()
      .filter(
        (workspace) =>
          !this.db
            .select()
            .from(projectWorkspaceCopies)
            .where(eq(projectWorkspaceCopies.localWorkspaceId, workspace.id))
            .get(),
      );
    for (const workspace of workspaces) {
      const resources = this.db
        .select()
        .from(projectWorkspaceResources)
        .where(eq(projectWorkspaceResources.localWorkspaceId, workspace.id))
        .all();
      if (
        resources.length &&
        !resources.some(
          (resource) => resource.enabled && resource.capabilities.read,
        )
      )
        continue;
      const writable =
        !resources.length ||
        resources.some(
          (resource) =>
            resource.enabled &&
            resource.capabilities.write &&
            resource.accessMode !== 'read_only',
        );
      const workspaceRoot = await realpath(workspace.path);
      const root = workspace.primary
        ? await gitChild(workspaceRoot, 'dossiers')
        : workspaceRoot;
      const children = await readdir(root, { withFileTypes: true }).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return [];
          throw error;
        },
      );
      for (const child of children.filter(
        (child) =>
          child.isDirectory() &&
          !child.name.startsWith('.') &&
          !dependencyDirectories.has(child.name),
      )) {
        const id = `folder-${digest(JSON.stringify([workspace.id, child.name])).slice(0, 32)}`;
        const { files, readIssue } = await this.readFolder(root, child.name);
        entries.push({
          id,
          title: child.name,
          kind: 'folder',
          goal: '',
          labels: [...new Set(files.flatMap((file) => file.labels))],
          approvedHash: null,
          files,
          hash: digest(
            JSON.stringify([
              readIssue,
              files.map((file) => [file.name, file.sha256]),
            ]),
          ),
          validation: 'not_required',
          nestedDirectories: [],
          business: null,
          storage: 'local',
          available: !readIssue,
          writable: writable && !readIssue,
          ...(readIssue ? { readIssue } : {}),
          origin: 'folder',
        });
      }
      const rootFiles = children.filter(
        (child) => child.isFile() && !child.name.startsWith('.'),
      );
      if (rootFiles.length && workspace.primary) {
        const { files, readIssue } = await this.readFolder(root, '', false);
        entries.push({
          id: `folder-${digest(JSON.stringify([workspace.id, '.'])).slice(0, 32)}`,
          title: 'Documents',
          kind: 'folder',
          goal: '',
          labels: [],
          approvedHash: null,
          files,
          hash: digest(
            JSON.stringify([
              readIssue,
              files.map((file) => [file.name, file.sha256]),
            ]),
          ),
          validation: 'not_required',
          nestedDirectories: [],
          business: null,
          storage: 'local',
          available: !readIssue,
          writable: writable && !readIssue,
          ...(readIssue ? { readIssue } : {}),
          origin: 'folder',
        });
      }
    }
    return entries;
  }
  private async readFolder(
    root: string,
    folder: string,
    recursive = true,
  ): Promise<{ files: File[]; readIssue?: DocumentReadIssue }> {
    try {
      return { files: await this.folderFiles(root, folder, recursive) };
    } catch (error) {
      const codes: Record<string, DocumentReadIssue> = {
        DOCUMENT_LIBRARY_TOO_MANY_FILES: 'tooManyFiles',
        DOCUMENT_FOLDER_TOO_DEEP: 'tooDeep',
        DOCUMENT_LIBRARY_UNSAFE_LINK: 'unsafePath',
        GIT_DELIVERABLES_UNSAFE_PATH: 'unsafePath',
        GIT_DELIVERABLES_FILE_LIMIT: 'fileLimit',
      };
      const issue =
        error instanceof BadRequestException &&
        Object.hasOwn(codes, error.message)
          ? codes[error.message]
          : undefined;
      if (issue) return { files: [], readIssue: issue };
      if (
        error instanceof ConflictException &&
        error.message === 'GIT_DELIVERABLES_CHANGED'
      )
        return { files: [], readIssue: 'unavailable' };
      if (
        ['ENOENT', 'EACCES', 'EPERM'].includes(
          (error as NodeJS.ErrnoException)?.code ?? '',
        )
      )
        return { files: [], readIssue: 'unavailable' };
      throw error;
    }
  }
  private async folderFiles(
    root: string,
    folder: string,
    recursive = true,
  ): Promise<File[]> {
    const files: File[] = [];
    const walk = async (directory: string, depth: number) => {
      if (depth > 16) throw new BadRequestException('DOCUMENT_FOLDER_TOO_DEEP');
      const safe = directory
        ? await gitChild(root, directory)
        : await realpath(root);
      for (const child of await readdir(safe, { withFileTypes: true })) {
        if (
          child.name.startsWith('.') ||
          ((child.isDirectory() || child.isSymbolicLink()) &&
            dependencyDirectories.has(child.name))
        )
          continue;
        if (child.isSymbolicLink())
          throw new BadRequestException('DOCUMENT_LIBRARY_UNSAFE_LINK');
        const path = directory ? `${directory}/${child.name}` : child.name;
        if (child.isDirectory()) {
          if (recursive) await walk(path, depth + 1);
          continue;
        }
        if (!child.isFile()) continue;
        if (files.length >= 1000)
          throw new BadRequestException('DOCUMENT_LIBRARY_TOO_MANY_FILES');
        const bytes = await readGitFile(root, path);
        if (!bytes) continue;
        const name = folder ? relative(folder, path) : child.name;
        const parts = name.split('/');
        const labels = parts.slice(0, -1).map((part) => part.slice(0, 80));
        files.push({
          name,
          labels,
          sha256: digest(bytes),
          size: bytes.length,
          path: await gitChild(root, path),
          versions: [],
          currentVersionNumber: 1,
        });
      }
    };
    await walk(folder, 0);
    return files;
  }
  private async inventory(
    context: Awaited<ReturnType<UnifiedDocumentsService['context']>>,
  ) {
    const legacy = await this.legacy(context);
    const records = new Map<string, UnifiedEntry>();
    const native = (state: NativeState | null, storage: Storage) => {
      for (const entry of state?.entries ?? []) {
        const chosen = context.locations.entries[entry.id]?.storage;
        if (chosen && chosen !== storage) continue;
        if (context.locations.entries[entry.id]?.managed === false) continue;
        records.set(entry.id, {
          ...entry,
          storage,
          origin: storage,
          available: true,
          writable:
            (storage === 'local' || Boolean(context.copy?.writable)) &&
            (!entry.business ||
              !['finalized', 'archived'].includes(
                this.deliverables.get(
                  context.projectId,
                  entry.business.boardId,
                  entry.business.id,
                ).lifecycleStatus,
              )),
        });
      }
    };
    for (const entry of legacy) records.set(entry.id, entry);
    native(context.local, 'local');
    native(context.gitState, 'git');
    // A business binding must not appear again under its former database identity.
    for (const entry of [...records.values()])
      if (entry.business && !entry.id.startsWith('legacy-'))
        records.delete(
          this.legacyId(
            context.projectId,
            entry.business.boardId,
            entry.business.id,
          ),
        );
    for (const [id, choice] of Object.entries(context.locations.entries)) {
      if (
        choice.storage !== 'git' ||
        !this.native.readableEntry(context.projectId, id)
      )
        continue;
      const current = context.gitState?.entries.find(
        (entry) => entry.id === id,
      );
      if (!current)
        records.set(id, {
          id,
          title: choice.title,
          kind: choice.kind,
          goal: choice.goal,
          labels: [],
          approvedHash: null,
          files: [],
          hash: digest(JSON.stringify([id, context.copy?.id, 'missing'])),
          validation: 'pending',
          nestedDirectories: [],
          business: records.get(id)?.business ?? null,
          storage: 'git',
          origin: 'git',
          available: false,
          writable: Boolean(context.copy?.writable),
        });
    }
    return [...records.values()].sort((a, b) => a.title.localeCompare(b.title));
  }
  async read(projectId: string, input: unknown) {
    const context = await this.context(projectId, input);
    const entries = await this.inventory(context);
    return {
      revision: digest(
        JSON.stringify([
          context.locationsHash,
          context.local.revision,
          context.gitState?.revision,
          entries.map((entry) => [entry.id, entry.hash, entry.storage]),
        ]),
      ),
      directory: context.local.directory,
      copyId: context.copy?.id ?? null,
      copies: context.local.copies,
      gitAvailable: context.gitAvailable,
      writable: true,
      entries,
    };
  }
  private async saveLocations(
    context: Awaited<ReturnType<UnifiedDocumentsService['context']>>,
  ) {
    const content = Buffer.from(
      JSON.stringify(locationsSchema.parse(context.locations), null, 2) + '\n',
    );
    await writeGitFile(
      context.archive,
      'document-locations.json',
      content,
      context.locationsHash,
    );
    context.locationsHash = digest(content);
  }
  private async location(
    context: Awaited<ReturnType<UnifiedDocumentsService['context']>>,
    storage: Storage,
  ) {
    if (storage === 'git' && (!context.copy || !context.gitRoot))
      throw new ConflictException('DOCUMENT_AGENT_GIT_COPY_REQUIRED');
    if (storage === 'git' && !context.copy?.writable)
      throw new ForbiddenException('DOCUMENT_LIBRARY_READ_ONLY');
    const copyId = storage === 'git' ? context.copy.id : null;
    let state = await this.native.read(context.projectId, {
      agentThreadId: context.agentThreadId,
      copyId,
    });
    if (!state.revision)
      state = await this.native.mutate(context.projectId, {
        agentThreadId: context.agentThreadId,
        copyId,
        revision: null,
        action: 'initialize',
      });
    const root = storage === 'git' ? context.gitRoot! : context.root;
    return { root, store: new DocumentLibraryStore(root), state, copyId };
  }
  async mutate(projectId: string, input: unknown) {
    requireExecutionAccess();
    const parsed = unifiedDocumentCommandSchema.safeParse(input);
    if (!parsed.success)
      throw new BadRequestException('DOCUMENT_LIBRARY_INVALID_REQUEST');
    const command = parsed.data;
    if (this.busy.has(projectId))
      throw new ConflictException('DOCUMENT_LIBRARY_BUSY');
    this.busy.add(projectId);
    try {
      let context = await this.context(projectId, command);
      const before = await this.read(projectId, command);
      if (before.revision !== command.revision)
        throw new ConflictException('DOCUMENT_LIBRARY_CHANGED');
      let entry = before.entries.find((entry) => entry.id === command.entryId);
      if (command.action === 'transfer') {
        if (!entry || !command.storage)
          throw new BadRequestException('Document entry and storage required');
        if (entry.storage !== command.storage)
          await this.transfer(context, entry, command.storage);
        return this.read(projectId, command);
      }
      const storage = entry?.storage ?? command.storage ?? 'local';
      if (entry && !entry.writable)
        throw new ForbiddenException('DOCUMENT_LIBRARY_READ_ONLY');
      if (entry && entry.origin === 'folder' && command.fileName) {
        const names = this.fileNames(entry.files);
        command.fileName = names.get(command.fileName) ?? command.fileName;
      }
      if (entry && ['folder', 'deliverable'].includes(entry.origin)) {
        await this.transfer(context, entry, storage);
        context = await this.context(projectId, command);
        entry = (await this.read(projectId, command)).entries.find(
          (item) => item.id === entry!.id,
        );
      }
      if (entry && !entry.available && command.action !== 'write')
        throw new ConflictException('DOCUMENT_ENTRY_MISSING_IN_AGENT_COPY');
      let target = await this.location(context, storage);
      if (entry && !entry.available && command.action === 'write') {
        const { library, revision } = await target.store.read();
        library.entries.push(
          libraryEntry.parse({
            id: entry.id,
            title: entry.title,
            kind: entry.kind,
            goal: entry.goal,
            labels: [],
            files: [],
          }),
        );
        await this.gate.mutate(() => target.store.save(library, revision), {
          copyPath: target.root,
        });
        target = await this.location(context, storage);
      }
      const body = { ...command };
      delete body.storage;
      const state = await this.native.mutate(projectId, {
        ...body,
        copyId: target.copyId,
        revision: target.state.revision,
      });
      if (command.action === 'create') {
        const created = state.entries.find(
          (entry) =>
            !target.state.entries.some((previous) => previous.id === entry.id),
        );
        if (!created) throw new ConflictException('DOCUMENT_LIBRARY_CHANGED');
        context.locations.entries[created.id] = {
          storage,
          title: created.title,
          kind: created.kind,
          goal: created.goal,
          managed: true,
          inactive: {},
        };
        await this.saveLocations(context);
      }
      return this.read(projectId, command);
    } finally {
      this.busy.delete(projectId);
    }
  }
  private fileNames(files: File[]) {
    const names = new Map<string, string>();
    const used = new Set<string>();
    for (const file of files) {
      let name = basename(file.name);
      if (used.has(name.toLocaleLowerCase()))
        name = `${digest(file.name).slice(0, 8)}-${name}`;
      libraryFileName.parse(name);
      used.add(name.toLocaleLowerCase());
      names.set(file.name, name);
    }
    return names;
  }
  private async transfer(
    context: Awaited<ReturnType<UnifiedDocumentsService['context']>>,
    entry: UnifiedEntry,
    storage: Storage,
  ) {
    if (!entry.available || !entry.writable)
      throw new ConflictException('DOCUMENT_ENTRY_UNAVAILABLE');
    if (storage === 'git' && entry.business) {
      const item = this.deliverables.get(
        context.projectId,
        entry.business.boardId,
        entry.business.id,
      );
      if (item.confidentiality === 'restricted')
        throw new ForbiddenException('DOCUMENT_RESTRICTED_GIT_EXPORT');
    }
    const target = await this.location(context, storage);
    const copy = async () => {
      if (
        entry.business &&
        entry.origin === 'deliverable' &&
        this.deliverables.get(
          context.projectId,
          entry.business.boardId,
          entry.business.id,
        ).version !== entry.business.version
      )
        throw new ConflictException('DOCUMENT_LIBRARY_CHANGED');
      const { library, revision } = await target.store.read();
      const existing = library.entries.find((item) => item.id === entry.id);
      const destination = existing
        ? await target.store.inspect(library, existing)
        : null;
      const choice = context.locations.entries[entry.id];
      const targetKey = storage === 'git' ? context.copy.id : 'local';
      if (
        existing &&
        (await target.store.inspect(library, existing)).hash !==
          choice?.inactive[targetKey] &&
        entry.origin !== storage
      ) {
        const actual = await target.store.inspect(library, existing);
        const same =
          existing.title === entry.title &&
          existing.kind === entry.kind &&
          existing.goal === entry.goal &&
          JSON.stringify(existing.labels) === JSON.stringify(entry.labels) &&
          actual.files.length === entry.files.length &&
          entry.files.every((file) =>
            actual.files.some(
              (candidate) =>
                candidate.name === basename(file.name) &&
                candidate.sha256 === file.sha256 &&
                JSON.stringify(candidate.labels) ===
                  JSON.stringify(file.labels),
            ),
          );
        if (!same) throw new ConflictException('DOCUMENT_TRANSFER_COLLISION');
      }
      if (!choice) {
        context.locations.entries[entry.id] = {
          storage: entry.storage,
          title: entry.title,
          kind: entry.kind,
          goal: entry.goal,
          managed: !['deliverable', 'folder'].includes(entry.origin),
          inactive: {},
        };
        await this.saveLocations(context);
      }
      const transferred = libraryEntry.parse({
        id: entry.id,
        title: entry.title,
        kind: entry.kind,
        goal: entry.goal,
        labels: entry.labels,
        files: [],
      });
      library.entries = library.entries.filter((item) => item.id !== entry.id);
      library.entries.push(transferred);
      const names = this.fileNames(entry.files);
      for (const file of entry.files) {
        const name = names.get(file.name)!;
        const versions = await this.versions(context, entry, file);
        const old =
          existing?.files.find((file) => file.name === name)?.versions ?? [];
        const merged = [...old];
        for (const version of versions) {
          if (
            digest(version.bytes) !== version.metadata.sha256 ||
            version.bytes.length !== version.metadata.size
          )
            throw new ConflictException('DOCUMENT_VERSION_CHANGED');
          await target.store.retainVersion(
            library,
            entry.id,
            name,
            version.bytes,
          );
          if (!merged.some((previous) => previous.id === version.metadata.id))
            merged.push({ ...version.metadata, number: merged.length + 1 });
        }
        const current = await this.bytes(context, entry, file);
        if (digest(current) !== file.sha256)
          throw new ConflictException('DOCUMENT_LIBRARY_CHANGED');
        const relative = target.store.filePath(library, entry.id, name);
        const previous = await readGitFile(target.root, relative);
        if (
          existing &&
          (previous ? digest(previous) : null) !==
            (destination?.files.find((file) => file.name === name)?.sha256 ??
              null)
        )
          throw new ConflictException('DOCUMENT_LIBRARY_CHANGED');
        if (
          previous &&
          existing &&
          !old.some((version) => version.sha256 === digest(previous))
        ) {
          await target.store.retainVersion(library, entry.id, name, previous);
          merged.unshift({
            id: digest(previous),
            number: 1,
            sha256: digest(previous),
            size: previous.length,
            createdAt: Date.now(),
            author: '',
            comment: '',
          });
        }
        if (merged.at(-1)?.sha256 !== digest(current)) {
          await target.store.retainVersion(library, entry.id, name, current);
          merged.push({
            id: digest(JSON.stringify([file.name, file.sha256, 'current'])),
            number: merged.length + 1,
            sha256: digest(current),
            size: current.length,
            createdAt: Date.now(),
            author: '',
            comment: '',
          });
        }
        if (previous && !existing && digest(previous) !== digest(current))
          throw new ConflictException('DOCUMENT_TRANSFER_COLLISION');
        await target.store.write(
          library,
          entry.id,
          name,
          current,
          previous ? digest(previous) : null,
        );
        transferred.files.push({
          name,
          labels: file.labels,
          versions: merged.map((version, index) => ({
            ...version,
            number: index + 1,
          })),
        });
      }
      await target.store.save(library, revision);
      const inactive = {
        ...choice?.inactive,
        [entry.storage === 'git' ? context.copy.id : 'local']: entry.hash,
      };
      const fresh = await this.read(context.projectId, {
        agentThreadId: context.agentThreadId,
      });
      if (
        fresh.entries.find((current) => current.id === entry.id)?.hash !==
        entry.hash
      )
        throw new ConflictException('DOCUMENT_LIBRARY_CHANGED');
      if (entry.validation === 'approved') {
        const location = `document-reviews/${digest(target.root)}/${entry.id}.json`;
        const previous = await readGitFile(context.archive, location, 4096);
        await writeGitFile(
          context.archive,
          location,
          Buffer.from(
            JSON.stringify({
              hash: (await target.store.inspect(library, transferred)).hash,
              transferredAt: Date.now(),
              sourceStorage: entry.storage,
            }),
          ),
          previous ? digest(previous) : null,
        );
      }
      context.locations.entries[entry.id] = {
        storage,
        managed: true,
        title: entry.title,
        kind: entry.kind,
        goal: entry.goal,
        inactive,
      };
      await this.saveLocations(context); // commit point: one authoritative storage, never a sync pair
    };
    const execute = () =>
      entry.origin === 'deliverable' && entry.business
        ? this.deliverables.withDocumentStorageTransfer(
            context.projectId,
            entry.business.boardId,
            entry.business.id,
            copy,
          )
        : copy();
    const scope =
      context.gitRoot && (entry.storage === 'git' || storage === 'git')
        ? context.gitRoot
        : join(context.root, target.state.directory, entry.id);
    const source =
      entry.origin === 'deliverable' && entry.files[0]
        ? join(entry.files[0].path, '..')
        : entry.origin === 'folder' && entry.files[0]
          ? entry.files[0].path
              .slice(0, -entry.files[0].name.length)
              .replace(/\/$/, '')
          : entry.storage === 'local'
            ? join(context.root, context.local.directory, entry.id)
            : context.gitRoot;
    if (
      source &&
      !source.startsWith(scope + '/') &&
      !scope.startsWith(source + '/') &&
      source !== scope
    )
      await this.mutateScope(
        () => this.mutateScope(execute, { copyPath: source }),
        {
          copyPath: scope,
        },
      );
    else await this.mutateScope(execute, { copyPath: scope });
  }
  private mutateScope<T>(operation: () => Promise<T>, scope: AgentGitScope) {
    const thread = currentAccess()?.localAgentThreadId;
    return thread
      ? this.gate.mutateFromAgent(thread, operation, scope)
      : this.gate.mutate(operation, scope);
  }
  private async bytes(
    context: Awaited<ReturnType<UnifiedDocumentsService['context']>>,
    entry: UnifiedEntry,
    file: File,
  ) {
    if (entry.origin === 'deliverable') {
      const documents = this.deliverables.documents(
        context.projectId,
        entry.business!.boardId,
        entry.business!.id,
      );
      const document = documents.find((doc) => doc.name === file.name)!;
      const version = document.versions.find(
        (version) => version.number === document.currentVersionNumber,
      )!;
      return readFile(
        (
          await this.deliverables.documentVersionFile(
            context.projectId,
            entry.business!.boardId,
            entry.business!.id,
            document.id,
            version.id,
          )
        ).path,
      );
    }
    if (entry.origin === 'folder') {
      const workspace = this.db
        .select()
        .from(projectWorkspaces)
        .where(eq(projectWorkspaces.projectId, context.projectId))
        .all()
        .filter((workspace) => file.path.startsWith(workspace.path + '/'))
        .sort((a, b) => b.path.length - a.path.length)[0];
      if (!workspace)
        throw new ForbiddenException('Document workspace unavailable');
      const bytes = await readGitFile(
        await realpath(workspace.path),
        relative(workspace.path, file.path),
      );
      if (!bytes) throw new NotFoundException('Document not found');
      return bytes;
    }
    return Buffer.from(
      (
        await this.native.file(
          context.projectId,
          {
            agentThreadId: context.agentThreadId,
            copyId: entry.storage === 'git' ? context.copy.id : null,
          },
          entry.id,
          file.name,
        )
      ).content,
      'base64',
    );
  }
  private async versions(
    context: Awaited<ReturnType<UnifiedDocumentsService['context']>>,
    entry: UnifiedEntry,
    file: File,
  ) {
    const versions: {
      metadata: NonNullable<DocumentEntry['files'][number]['versions']>[number];
      bytes: Buffer;
    }[] = [];
    if (entry.origin === 'deliverable') {
      const document = this.deliverables
        .documents(
          context.projectId,
          entry.business!.boardId,
          entry.business!.id,
        )
        .find((doc) => doc.name === file.name)!;
      for (const version of [...document.versions].sort(
        (a, b) => a.number - b.number,
      ))
        versions.push({
          metadata: {
            id: version.id,
            number: version.number,
            sha256: version.sha256,
            size: version.size,
            createdAt: version.createdAt,
            author: version.authorName,
            comment: version.comment,
          },
          bytes: await readFile(
            (
              await this.deliverables.documentVersionFile(
                context.projectId,
                entry.business!.boardId,
                entry.business!.id,
                document.id,
                version.id,
              )
            ).path,
          ),
        });
    } else if (entry.origin !== 'folder') {
      const scope = {
        agentThreadId: context.agentThreadId,
        copyId: entry.storage === 'git' ? context.copy.id : null,
      };
      for (const version of file.versions) {
        const bytes = Buffer.from(
          (
            await this.native.historicalFile(
              context.projectId,
              scope,
              entry.id,
              file.name,
              version.sha256,
            )
          ).content,
          'base64',
        );
        versions.push({
          metadata: {
            ...version,
            id: version.id ?? digest(JSON.stringify(version)),
          },
          bytes,
        });
      }
      for (const hash of await this.native.history(
        context.projectId,
        scope,
        entry.id,
        file.name,
      )) {
        if (versions.some((version) => version.metadata.sha256 === hash))
          continue;
        const bytes = Buffer.from(
          (
            await this.native.historicalFile(
              context.projectId,
              scope,
              entry.id,
              file.name,
              hash,
            )
          ).content,
          'base64',
        );
        versions.push({
          metadata: {
            id: hash,
            number: versions.length + 1,
            sha256: hash,
            size: bytes.length,
            createdAt: 0,
            author: '',
            comment: '',
          },
          bytes,
        });
      }
      if (entry.business) {
        const original = this.deliverables
          .documents(
            context.projectId,
            entry.business.boardId,
            entry.business.id,
          )
          .find((document) => document.name === file.name);
        const retained = [] as typeof versions;
        for (const version of [...(original?.versions ?? [])].sort(
          (a, b) => a.number - b.number,
        )) {
          if (
            versions.some((candidate) => candidate.metadata.id === version.id)
          )
            continue;
          const source = await this.deliverables.documentVersionFile(
            context.projectId,
            entry.business.boardId,
            entry.business.id,
            original!.id,
            version.id,
          );
          retained.push({
            metadata: {
              id: version.id,
              number: version.number,
              sha256: version.sha256,
              size: version.size,
              createdAt: version.createdAt,
              author: version.authorName,
              comment: version.comment,
            },
            bytes: await readFile(source.path),
          });
        }
        versions.unshift(...retained);
      }
    }
    if (file.sha256 && versions.at(-1)?.metadata.sha256 !== file.sha256) {
      const bytes = await this.bytes(context, entry, file);
      if (digest(bytes) !== file.sha256)
        throw new ConflictException('DOCUMENT_LIBRARY_CHANGED');
      versions.push({
        metadata: {
          id: digest(JSON.stringify([file.name, file.sha256, 'observed'])),
          number: file.currentVersionNumber,
          sha256: file.sha256,
          size: bytes.length,
          createdAt: 0,
          author: '',
          comment: '',
        },
        bytes,
      });
    }
    for (const version of versions)
      if (digest(version.bytes) !== version.metadata.sha256)
        throw new ConflictException('DOCUMENT_VERSION_CHANGED');
    return versions;
  }
  async publication(
    projectId: string,
    boardId: string,
    deliverableId: string,
    threadId: string,
    source: string,
    expectedVersion?: unknown,
    documentId?: string,
    comment = '',
  ) {
    const context = await this.context(projectId, { agentThreadId: threadId });
    const item = this.deliverables.get(projectId, boardId, deliverableId);
    if (['finalized', 'archived'].includes(item.lifecycleStatus))
      throw new ConflictException('Document is read only');
    const binding = this.db
      .select()
      .from(projectResources)
      .where(eq(projectResources.id, boardId))
      .get()!;
    const bindings = z
      .record(z.string(), z.string())
      .parse(binding.config.documentEntryBindings ?? {});
    const id =
      Object.keys(bindings).find((id) => bindings[id] === deliverableId) ??
      this.legacyId(projectId, boardId, deliverableId);
    const state = await this.read(projectId, { agentThreadId: threadId });
    const entry = state.entries.find((entry) => entry.id === id);
    if (!entry || entry.origin === 'deliverable') return null;
    const resolved = await realpath(source);
    const relativeSource = relative(context.archive, resolved).split('/');
    if (
      resolved !== source ||
      relativeSource.length !== 4 ||
      relativeSource[0] !== 'livrables' ||
      relativeSource[1] !== '.version-staging' ||
      relativeSource.some((part) => !part || part === '..')
    )
      throw new BadRequestException('Invalid publication stage');
    const bytes = await readGitFile(context.archive, relativeSource.join('/'));
    if (!bytes) throw new NotFoundException('Publication stage missing');
    const name = basename(source);
    const oldDocument = this.deliverables
      .documents(projectId, boardId, deliverableId)
      .find((document) => document.id === documentId);
    if (
      documentId &&
      !oldDocument &&
      documentId !== digest(JSON.stringify([id, name]))
    )
      throw new NotFoundException('Document not found');
    const current = entry.files.find(
      (file) => file.name === (oldDocument?.name ?? name),
    );
    if (documentId && (current?.currentVersionNumber ?? 0) !== expectedVersion)
      throw new ConflictException('DOCUMENT_LIBRARY_CHANGED');
    const saved = await this.mutate(projectId, {
      agentThreadId: threadId,
      revision: state.revision,
      action: 'write',
      entryId: id,
      fileName: oldDocument?.name ?? name,
      expectedHash: current?.sha256 ?? null,
      content: bytes.toString('base64'),
      comment,
    });
    const file = saved.entries
      .find((entry) => entry.id === id)!
      .files.find((file) => file.name === (oldDocument?.name ?? name))!;
    return {
      documentId: documentId ?? digest(JSON.stringify([id, file.name])),
      version: file.currentVersionNumber,
      path: file.path,
    };
  }
  async agentContext(
    threadId: string,
    mode: 'summary' | 'publication' = 'summary',
  ) {
    const binding = this.db
      .select()
      .from(projectAgentThreads)
      .where(eq(projectAgentThreads.threadId, threadId))
      .get();
    if (!binding) return null;
    const state = await this.read(binding.projectId, {
      agentThreadId: threadId,
    });
    const sourceEntries =
      mode === 'publication'
        ? state.entries.filter((entry) => entry.business)
        : [...state.entries].sort(
            (a, b) =>
              Number(b.kind === 'deliverable') -
              Number(a.kind === 'deliverable'),
          );
    const selected =
      mode === 'publication' ? sourceEntries : sourceEntries.slice(0, 100);
    let remaining = mode === 'publication' ? Infinity : 100;
    return {
      copyId: state.copyId,
      entryCount: sourceEntries.length,
      entriesTruncated: selected.length < sourceEntries.length,
      entries: selected.map((entry) => {
        const visible = entry.files.slice(
          0,
          Math.min(remaining, mode === 'publication' ? Infinity : 20),
        );
        remaining -= visible.length;
        const originals = entry.business
          ? this.deliverables.documents(
              binding.projectId,
              entry.business.boardId,
              entry.business.id,
            )
          : [];
        const first = entry.files[0];
        return {
          id: entry.id,
          title: entry.title,
          kind: entry.kind,
          storage: entry.storage,
          available: entry.available,
          readIssue: entry.readIssue,
          business: entry.business,
          directory: first?.path.endsWith('/' + first.name)
            ? first.path.slice(0, -first.name.length - 1)
            : undefined,
          fileCount: entry.files.length,
          documentsTruncated: visible.length < entry.files.length,
          documents: visible.map((file) => ({
            documentId:
              originals.find((document) => document.name === file.name)?.id ??
              digest(JSON.stringify([entry.id, file.name])),
            name: file.name,
            path: file.path,
            version: file.currentVersionNumber,
            sha256: file.sha256,
          })),
        };
      }),
    };
  }

  async file(projectId: string, input: unknown, entryId: string, name: string) {
    const context = await this.context(projectId, input);
    const entry = (await this.inventory(context)).find(
      (entry) => entry.id === entryId,
    );
    const file = entry?.files.find((file) => file.name === name);
    if (!entry || !file || !entry.available)
      throw new NotFoundException('Document not found');
    const bytes = await this.bytes(context, entry, file);
    return {
      name: basename(name),
      content: bytes.toString('base64'),
      sha256: digest(bytes),
    };
  }
  async history(
    projectId: string,
    input: unknown,
    entryId: string,
    name: string,
    hash?: string,
  ) {
    const context = await this.context(projectId, input);
    const entry = (await this.inventory(context)).find(
      (entry) => entry.id === entryId,
    );
    const file = entry?.files.find((file) => file.name === name);
    if (!entry || !file) throw new NotFoundException('Document not found');
    const versions = await this.versions(context, entry, file);
    if (!hash)
      return [...new Set(versions.map((version) => version.metadata.sha256))];
    const version = versions.find(
      (version) => version.metadata.sha256 === hash,
    );
    if (!version) throw new NotFoundException('Document version not found');
    return {
      name: basename(name),
      content: version.bytes.toString('base64'),
      sha256: hash,
    };
  }
}
