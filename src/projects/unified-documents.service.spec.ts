import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import {
  mkdtemp,
  realpath,
  mkdir,
  readFile,
  readdir,
  writeFile,
  rm,
  symlink,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import {
  createTestDatabase,
  type TestDatabase,
} from '../database/database.testing';
import * as schema from '../database/schema';
import { DeliverablesService } from '../deliverables/deliverables.service';
import { DocumentOrganizationService } from '../deliverables/document-organization.service';
import { FilesService } from '../files/files.service';
import { IdentityService } from '../auth/identity.service';
import { ActiveFoldersService } from '../active-folders/active-folders.service';
import { SECURITY_SETTING_KEYS } from '../settings/settings.definitions';
import type { SettingsService } from '../settings/settings.service';
import type { WorkspaceCopiesService } from './workspace-copies.service';
import type { WorkspaceGitService } from './workspace-git.service';
import type { GitMutationGateService } from '../threads/git-mutation-gate.service';
import { DocumentLibraryService } from './document-library.service';
import { UnifiedDocumentsService } from './unified-documents.service';
import { digest } from '../deliverables/git-deliverables-format';
import { DocumentLibraryStore } from '../deliverables/document-library';
import { accessContext } from '../auth/access-context';

let database: TestDatabase,
  root: string,
  repos: Record<string, string>,
  native: DocumentLibraryService,
  service: UnifiedDocumentsService,
  deliverables: DeliverablesService,
  organization: DocumentOrganizationService;
let copies: ReturnType<WorkspaceCopiesService['list']>;
const locks: string[] = [];
beforeEach(async () => {
  database = createTestDatabase();
  root = await realpath(await mkdtemp(join(tmpdir(), 'unified-documents-')));
  repos = { a: join(root, 'copy-a'), b: join(root, 'copy-b') };
  for (const directory of ['.mergeron-system', 'dossiers', 'copy-a', 'copy-b'])
    await mkdir(join(root, directory));
  database.db
    .insert(schema.projects)
    .values({
      id: 'p',
      name: 'Project',
      workspacePath: root,
      workspaceLayoutVersion: 4,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  database.db
    .insert(schema.projectWorkspaces)
    .values({
      id: 'w',
      projectId: 'p',
      name: 'Main',
      path: root,
      primary: true,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  database.db
    .insert(schema.projectResources)
    .values({
      id: 'board',
      projectId: 'p',
      type: 'deliverable_board',
      name: 'Deliverables',
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  for (const agent of ['a', 'b'])
    database.db
      .insert(schema.projectAgentThreads)
      .values({
        threadId: agent,
        projectId: 'p',
        workspacePath: repos[agent],
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  copies = ['a', 'b'].map((agent) => ({
    id: agent,
    projectId: 'p',
    name: `Copy ${agent}`,
    ownerAgentIds: [agent],
    ownerThreadIds: [agent],
    sourceType: 'git',
    sourceEnabled: true,
    state: 'ready',
    localPath: repos[agent],
    accessMode: 'read_write',
  })) as ReturnType<WorkspaceCopiesService['list']>;
  const copyService = {
    list: () => copies,
  } as unknown as WorkspaceCopiesService;
  const git = {
    directory: (_project: string, copy: string) => Promise.resolve(repos[copy]),
  } as WorkspaceGitService;
  const gate = {
    mutate: async <T>(
      operation: () => Promise<T>,
      scope?: { copyPath: string },
    ) => {
      locks.push(scope?.copyPath ?? 'global');
      return operation();
    },
    mutateFromAgent: async <T>(
      _agent: string,
      operation: () => Promise<T>,
      scope?: { copyPath: string },
    ) => {
      locks.push(scope?.copyPath ?? 'global');
      return operation();
    },
  } as GitMutationGateService;
  const settings = {
    getStringSetting: (key: string) =>
      key === SECURITY_SETTING_KEYS.workspaceRoots ? root : '',
    getSetting: () => ({ value: '' }),
    onChange: () => () => {},
  } as unknown as SettingsService;
  const identities = new IdentityService(database.db);
  deliverables = new DeliverablesService(
    database.db,
    new FilesService(settings, database.db),
    identities,
    new ActiveFoldersService(database.db),
  );
  organization = new DocumentOrganizationService(
    database.db,
    deliverables,
    identities,
  );
  native = new DocumentLibraryService(
    database.db,
    copyService,
    git,
    deliverables,
    organization,
    gate,
  );
  service = new UnifiedDocumentsService(
    database.db,
    native,
    deliverables,
    organization,
    copyService,
    git,
    gate,
  );
  service.onModuleInit();
  locks.length = 0;
});
afterEach(async () => {
  organization.onModuleDestroy();
  database.sqlite.close();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});
const read = (agent = 'a') => service.read('p', { agentThreadId: agent });
async function command(input: Record<string, unknown>, agent = 'a') {
  return service.mutate('p', {
    agentThreadId: agent,
    revision: (await read(agent)).revision,
    ...input,
  });
}
async function create(storage: 'local' | 'git' = 'local') {
  return (
    await command({
      action: 'create',
      title: 'Research',
      kind: 'folder',
      storage,
    })
  ).entries.find((entry) => entry.title === 'Research')!;
}
async function save(id: string, text: string, agent = 'a') {
  const entry = (await read(agent)).entries.find((entry) => entry.id === id)!;
  return command(
    {
      action: 'write',
      entryId: id,
      fileName: 'notes.md',
      content: Buffer.from(text).toString('base64'),
      expectedHash:
        entry.files.find((file) => file.name === 'notes.md')?.sha256 ?? null,
    },
    agent,
  );
}
async function legacy() {
  const item = await deliverables.create('p', 'board', {
    title: 'Existing deliverable',
  });
  const upload = async (text: string, id?: string, version?: number) => {
    async function* data() {
      await Promise.resolve();
      yield { filename: 'notes.md', stream: Readable.from(text) };
    }
    await deliverables.uploadDocuments('p', 'board', item.id, data(), {
      documentId: id,
      expectedVersion: version,
    });
  };
  await upload('original');
  const document = deliverables.documents('p', 'board', item.id)[0];
  await upload('reviewed', document.id, 1);
  return item;
}

it('lists existing folders and deliverables together without a migration action', async () => {
  await legacy();
  await mkdir(join(root, 'dossiers', 'References', 'Images'), {
    recursive: true,
  });
  await writeFile(
    join(root, 'dossiers', 'References', 'Images', 'photo.jpg'),
    Buffer.from([0, 255, 1]),
  );
  const state = await read();
  expect(
    state.entries.map((entry) => [entry.title, entry.kind, entry.storage]),
  ).toEqual([
    ['Existing deliverable', 'deliverable', 'local'],
    ['References', 'folder', 'local'],
  ]);
  expect(state.entries[1].files[0]).toMatchObject({
    name: 'Images/photo.jpg',
    labels: ['Images'],
  });
  expect(state.entries[0].files[0].versions).toHaveLength(2);
  expect(await readdir(root)).not.toContain('.mergeron-documents.json');
});
it('moves all versions into Git and back, keeps one displayed file and never synchronizes', async () => {
  const item = await legacy();
  const originalRows = database.db
    .select()
    .from(schema.projectDeliverableDocumentVersions)
    .all();
  const id = (await read()).entries[0].id;
  let state = await command({
    action: 'transfer',
    entryId: id,
    storage: 'git',
  });
  expect(state.entries).toHaveLength(1);
  expect(state.entries[0]).toMatchObject({ storage: 'git', available: true });
  expect(state.entries[0].files).toHaveLength(1);
  expect(state.entries[0].files[0].versions).toHaveLength(2);
  expect(await readFile(state.entries[0].files[0].path, 'utf8')).toBe(
    'reviewed',
  );
  expect(
    await readdir(
      join(repos.a, 'documents-projet', id, '.versions', digest('notes.md')),
    ),
  ).toHaveLength(2);
  await save(id, 'Git edit');
  state = await command({ action: 'transfer', entryId: id, storage: 'local' });
  expect(state.entries[0].files[0].versions).toHaveLength(3);
  expect(await readFile(state.entries[0].files[0].path, 'utf8')).toBe(
    'Git edit',
  );
  await save(id, 'local edit');
  state = await command({ action: 'transfer', entryId: id, storage: 'git' });
  expect(state.entries[0].files[0].versions).toHaveLength(4);
  expect(
    await service.history('p', { agentThreadId: 'a' }, id, 'notes.md'),
  ).toEqual(
    expect.arrayContaining([
      digest('original'),
      digest('reviewed'),
      digest('Git edit'),
      digest('local edit'),
    ]),
  );
  expect(
    database.db.select().from(schema.projectDeliverableDocumentVersions).all(),
  ).toEqual(originalRows);
  await expect(
    deliverables.addDocumentVersion(
      'p',
      'board',
      item.id,
      { path: join(root, 'old.md') },
      { personId: null, name: 'Agent' },
    ),
  ).rejects.toThrow('DOCUMENT_USE_UNIFIED_STORAGE');
  expect(locks).not.toContain('global');
});
it('keeps the two agent copies independent and never seeds another agent’s bytes', async () => {
  const entry = await create('git');
  await save(entry.id, 'only agent A');
  expect((await read('b')).entries[0]).toMatchObject({
    id: entry.id,
    storage: 'git',
    available: false,
    files: [],
  });
  await save(entry.id, 'only agent B', 'b');
  expect(
    (await service.file('p', { agentThreadId: 'a' }, entry.id, 'notes.md'))
      .content,
  ).toBe(Buffer.from('only agent A').toString('base64'));
  expect(
    (await service.file('p', { agentThreadId: 'b' }, entry.id, 'notes.md'))
      .content,
  ).toBe(Buffer.from('only agent B').toString('base64'));
  await expect(
    service.read('p', { agentThreadId: 'a', copyId: 'b' }),
  ).rejects.toThrow('NOT_OWNED');
});
it('works with local entries without Git and refuses a second copy for an agent', async () => {
  copies = [];
  const entry = await create();
  await save(entry.id, 'local only');
  expect((await read()).gitAvailable).toBe(false);
  await expect(
    command({ action: 'transfer', entryId: entry.id, storage: 'git' }),
  ).rejects.toThrow('GIT_COPY_REQUIRED');
  copies = ['first', 'second'].map((id) => ({
    id,
    ownerAgentIds: ['a'],
    sourceType: 'git',
    sourceEnabled: true,
    state: 'ready',
    accessMode: 'read_write',
  })) as typeof copies;
  await expect(read()).rejects.toThrow('GIT_AGENT_COPY_EXISTS');
});
it('preserves the source on a destination collision and resumes an interrupted verified copy', async () => {
  const entry = await create();
  await save(entry.id, 'source');
  await native.mutate('p', {
    agentThreadId: 'a',
    copyId: 'a',
    revision: null,
    action: 'initialize',
  });
  const store = new DocumentLibraryStore(repos.a);
  const state = await store.read();
  state.library.entries.push({
    id: entry.id,
    title: 'Other content',
    kind: 'folder',
    goal: '',
    labels: [],
    files: [],
    approvedHash: null,
  });
  await store.save(state.library, state.revision);
  await expect(
    command({ action: 'transfer', entryId: entry.id, storage: 'git' }),
  ).rejects.toThrow('COLLISION');
  expect((await read()).entries[0].storage).toBe('local');
  const clean = await store.read();
  clean.library.entries = [];
  await store.save(clean.library, clean.revision);
  const originalSave = vi.spyOn(
    service as unknown as {
      saveLocations: (context: unknown) => Promise<void>;
    },
    'saveLocations',
  );
  originalSave.mockRejectedValueOnce(new Error('interrupted before commit'));
  await expect(
    command({ action: 'transfer', entryId: entry.id, storage: 'git' }),
  ).rejects.toThrow('interrupted');
  originalSave.mockRestore();
  const git = await native.read('p', { agentThreadId: 'a', copyId: 'a' });
  expect(git.entries).toHaveLength(1); // destination is complete, source is still authoritative
  expect((await read()).entries[0].storage).toBe('local');
  expect(
    (await command({ action: 'transfer', entryId: entry.id, storage: 'git' }))
      .entries[0].storage,
  ).toBe('git');
});
it('publishes an agent draft directly in its Git copy with version history', async () => {
  await legacy();
  const id = (await read()).entries[0].id;
  await command({ action: 'transfer', entryId: id, storage: 'git' });
  const stage = join(
    root,
    '.mergeron-system',
    'livrables',
    '.version-staging',
    'request',
  );
  await mkdir(stage, { recursive: true });
  await writeFile(join(stage, 'notes.md'), 'published by A');
  const result = await accessContext.run(
    {
      localAgentThreadId: 'a',
      identity: { role: 'administrator', name: 'Agent A' } as never,
      identities: {
        requireProject: () => {},
        requireThread: () => {},
        requireAdministrator: () => {},
      } as never,
    },
    () =>
      service.publication(
        'p',
        'board',
        readLegacyId(),
        'a',
        join(stage, 'notes.md'),
        undefined,
        undefined,
        'Direct publication comment',
      ),
  );
  function readLegacyId() {
    return database.db.select().from(schema.projectDeliverables).all()[0].id;
  }
  expect(result?.version).toBe(3);
  expect((await read()).entries[0].files[0].versions.at(-1)).toMatchObject({
    author: 'Agent A',
    comment: 'Direct publication comment',
  });
  expect(await readFile(result!.path, 'utf8')).toBe('published by A');
  expect((await read('b')).entries[0].available).toBe(false);
});
it('rejects symlinks in legacy folders instead of reading outside their workspace', async () => {
  await mkdir(join(root, 'dossiers', 'Unsafe'));
  await symlink('/etc', join(root, 'dossiers', 'Unsafe', 'external'));
  const entry = (await read()).entries.find(
    (entry) => entry.title === 'Unsafe',
  )!;
  expect(entry).toMatchObject({
    available: false,
    writable: false,
    readIssue: 'unsafePath',
    files: [],
  });
});

it('exposes an external edit as the current version without losing retained versions', async () => {
  const entry = await create('git');
  await save(entry.id, 'retained');
  const first = (await read()).entries[0].files[0];
  await writeFile(first.path, 'external edit');
  const current = (await read()).entries[0].files[0];
  expect(current.currentVersionNumber).toBe(2);
  expect(
    await service.history('p', { agentThreadId: 'a' }, entry.id, 'notes.md'),
  ).toEqual(
    expect.arrayContaining([digest('retained'), digest('external edit')]),
  );
  const downloaded = await service.history(
    'p',
    { agentThreadId: 'a' },
    entry.id,
    'notes.md',
    digest('external edit'),
  );
  expect(downloaded).toMatchObject({
    content: Buffer.from('external edit').toString('base64'),
  });
  await save(entry.id, 'third');
  expect((await read()).entries[0].files[0].versions).toHaveLength(3);
});

it('rejects a symlink replacing the primary document directory', async () => {
  await rm(join(root, 'dossiers'), { recursive: true });
  await symlink(repos.b, join(root, 'dossiers'));
  await expect(read()).rejects.toThrow('UNSAFE_PATH');
});

async function manyFiles(directory: string, count: number) {
  await mkdir(directory, { recursive: true });
  for (let start = 0; start < count; start += 64)
    await Promise.all(
      Array.from({ length: Math.min(64, count - start) }, (_, offset) =>
        writeFile(join(directory, `file-${start + offset}.txt`), ''),
      ),
    );
}
it('ignores dependency and cache trees without hiding ordinary build documents', async () => {
  await legacy();
  const folder = join(root, 'dossiers', 'Workspace');
  await mkdir(join(folder, 'build'), { recursive: true });
  await writeFile(join(folder, 'reference.pdf'), 'document');
  await writeFile(join(folder, 'build', 'report.pdf'), 'report');
  await manyFiles(join(folder, 'node_modules', 'package'), 1100);
  await mkdir(join(folder, '__pycache__'));
  await writeFile(join(folder, '__pycache__', 'cache.pyc'), 'cache');
  await mkdir(join(root, 'dossiers', 'node_modules'));
  await writeFile(
    join(root, 'dossiers', 'node_modules', 'dependency.js'),
    'dependency',
  );
  const state = await read();
  expect(state.entries.map((entry) => entry.title)).toEqual([
    'Existing deliverable',
    'Workspace',
  ]);
  const entry = state.entries[1];
  expect(entry.available).toBe(true);
  expect(entry.readIssue).toBeUndefined();
  expect(entry.files.map((file) => file.name).sort()).toEqual([
    'build/report.pdf',
    'reference.pdf',
  ]);
  expect(
    await readFile(
      join(folder, 'node_modules', 'package', 'file-0.txt'),
      'utf8',
    ),
  ).toBe('');
});
it('isolates a genuinely oversized folder and refuses partial transfers', async () => {
  await legacy();
  await manyFiles(join(root, 'dossiers', 'Large'), 1001);
  await mkdir(join(root, 'dossiers', 'Small'));
  await writeFile(join(root, 'dossiers', 'Small', 'notes.md'), 'available');
  const state = await read();
  expect(state.entries).toHaveLength(3);
  const large = state.entries.find((entry) => entry.title === 'Large')!;
  expect(large).toMatchObject({
    available: false,
    writable: false,
    readIssue: 'tooManyFiles',
    files: [],
  });
  expect(
    state.entries.find((entry) => entry.title === 'Existing deliverable')
      ?.files,
  ).toHaveLength(1);
  expect(
    state.entries.find((entry) => entry.title === 'Small')?.files[0].sha256,
  ).toBe(digest('available'));
  await expect(
    service.mutate('p', {
      agentThreadId: 'a',
      revision: state.revision,
      action: 'transfer',
      entryId: large.id,
      storage: 'git',
    }),
  ).rejects.toThrow('DOCUMENT_ENTRY_UNAVAILABLE');
  expect(await readdir(repos.a)).not.toContain('.mergeron-documents.json');
}, 15000);

it('bounds automatic context while retaining the complete publication catalog and inventory', async () => {
  const item = await legacy();
  async function* uploads() {
    await Promise.resolve();
    for (let i = 0; i < 24; i++)
      yield { filename: `extra-${i}.md`, stream: Readable.from('retained') };
  }
  await deliverables.uploadDocuments('p', 'board', item.id, uploads(), {});
  for (let i = 0; i < 6; i++)
    await manyFiles(join(root, 'dossiers', `Alpha-${i}`), 30);
  const state = await read();
  expect(
    state.entries.reduce((count, entry) => count + entry.files.length, 0),
  ).toBe(205);
  const summary = (await service.agentContext('a'))!;
  expect(summary.entryCount).toBe(7);
  expect(summary.entriesTruncated).toBe(false);
  expect(summary.entries[0].kind).toBe('deliverable');
  expect(
    summary.entries.reduce((count, entry) => count + entry.documents.length, 0),
  ).toBe(100);
  expect(summary.entries.every((entry) => entry.documents.length <= 20)).toBe(
    true,
  );
  expect(summary.entries.at(-1)).toMatchObject({
    directory: join(root, 'dossiers', 'Alpha-5'),
    fileCount: 30,
    documentsTruncated: true,
    documents: [],
  });
  const catalog = (await service.agentContext('a', 'publication'))!;
  expect(catalog.entries).toHaveLength(1);
  expect(catalog.entries[0]).toMatchObject({
    fileCount: 25,
    documentsTruncated: false,
  });
  expect(catalog.entries[0].documents).toHaveLength(25);
});
