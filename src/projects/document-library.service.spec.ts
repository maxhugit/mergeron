import { Readable } from 'node:stream';
import { FilesService } from '../files/files.service';
import { IdentityService } from '../auth/identity.service';
import { ActiveFoldersService } from '../active-folders/active-folders.service';
import type { SettingsService } from '../settings/settings.service';
import { SECURITY_SETTING_KEYS } from '../settings/settings.definitions';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createTestDatabase,
  type TestDatabase,
} from '../database/database.testing';
import {
  projects,
  projectAgentThreads,
  projectResources,
  projectWorkspaces,
  projectDeliverableDocuments,
  projectDeliverableDocumentVersions,
} from '../database/schema';
import { DocumentLibraryService } from './document-library.service';
import type { WorkspaceCopiesService } from './workspace-copies.service';
import type { WorkspaceGitService } from './workspace-git.service';
import { DeliverablesService } from '../deliverables/deliverables.service';
import { DocumentOrganizationService } from '../deliverables/document-organization.service';
import type { GitMutationGateService } from '../threads/git-mutation-gate.service';
import { digest } from '../deliverables/git-deliverables-format';
let database: TestDatabase,
  root: string,
  repo: string,
  service: DocumentLibraryService;
const scope = { agentThreadId: 'agent', copyId: 'copy' };
beforeEach(async () => {
  database = createTestDatabase();
  root = await realpath(await mkdtemp(join(tmpdir(), 'library-service-')));
  repo = join(root, 'copy');
  await mkdir(repo);
  await mkdir(join(root, '.mergeron-system'));
  database.db
    .insert(projects)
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
    .insert(projectAgentThreads)
    .values({
      threadId: 'agent',
      projectId: 'p',
      workspacePath: repo,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  const copies = {
    list: () => [
      {
        id: 'copy',
        name: 'My copy',
        ownerAgentIds: ['agent'],
        sourceType: 'git',
        sourceEnabled: true,
        state: 'ready',
        accessMode: 'read_write',
      },
      {
        id: 'other',
        name: 'Other copy',
        ownerAgentIds: ['someone-else'],
        sourceType: 'git',
        sourceEnabled: true,
        state: 'ready',
        accessMode: 'read_write',
      },
    ],
  } as unknown as WorkspaceCopiesService;
  service = new DocumentLibraryService(
    database.db,
    copies,
    {
      directory: () => Promise.resolve(repo),
    } as unknown as WorkspaceGitService,
    {} as DeliverablesService,
    {} as DocumentOrganizationService,
    {
      mutate: (operation: () => Promise<unknown>) => operation(),
    } as GitMutationGateService,
  );
});
afterEach(async () => {
  database.sqlite.close();
  await rm(root, { recursive: true, force: true });
});
it('lists only this agent’s copies and rejects a crafted foreign copy selection', async () => {
  expect(
    (await service.read('p', scope)).copies.map((copy) => copy.id),
  ).toEqual(['copy']);
  await expect(
    service.read('p', { ...scope, copyId: 'other' }),
  ).rejects.toThrow('NOT_OWNED');
  await expect(
    service.read('p', { ...scope, agentThreadId: 'unknown' }),
  ).rejects.toThrow('Agent not found');
});
it('writes checkout bytes directly, retains prior bytes and detects external changes', async () => {
  let state = await service.mutate('p', {
    ...scope,
    revision: null,
    action: 'initialize',
  });
  state = await service.mutate('p', {
    ...scope,
    revision: state.revision,
    action: 'create',
    title: 'Notes',
    kind: 'deliverable',
    goal: 'Relire',
  });
  const entryId = state.entries[0].id;
  state = await service.mutate('p', {
    ...scope,
    revision: state.revision,
    action: 'write',
    entryId,
    fileName: 'notes.md',
    content: Buffer.from('first').toString('base64'),
    expectedHash: null,
  });
  state = await service.mutate('p', {
    ...scope,
    revision: state.revision,
    action: 'approve',
    entryId,
    hash: state.entries[0].hash,
  });
  expect(state.entries[0].validation).toBe('approved');
  state = await service.mutate('p', {
    ...scope,
    revision: state.revision,
    action: 'write',
    entryId,
    fileName: 'notes.md',
    content: Buffer.from('second').toString('base64'),
    expectedHash: digest('first'),
  });
  expect(
    await readFile(join(repo, 'documents-projet', entryId, 'notes.md'), 'utf8'),
  ).toBe('second');
  expect(state.entries[0].validation).toBe('outdated');
  expect(await service.history('p', scope, entryId, 'notes.md')).toEqual([
    digest('first'),
    digest('second'),
  ]);
  expect(
    (
      await service.historicalFile(
        'p',
        scope,
        entryId,
        'notes.md',
        digest('first'),
      )
    ).content,
  ).toBe(Buffer.from('first').toString('base64'));
  await writeFile(
    join(repo, 'documents-projet', entryId, 'notes.md'),
    'agent changed this',
  );
  await expect(
    service.mutate('p', {
      ...scope,
      revision: state.revision,
      action: 'write',
      entryId,
      fileName: 'notes.md',
      content: Buffer.from('stale').toString('base64'),
      expectedHash: digest('second'),
    }),
  ).rejects.toThrow('CHANGED');
});
it('does not trust an approval forged in a repository manifest', async () => {
  let state = await service.mutate('p', {
    ...scope,
    revision: null,
    action: 'initialize',
  });
  state = await service.mutate('p', {
    ...scope,
    revision: state.revision,
    action: 'create',
    title: 'Report',
    kind: 'deliverable',
  });
  const location = join(repo, '.mergeron-documents.json');
  const manifest = JSON.parse(await readFile(location, 'utf8')) as {
    entries: { approvedHash: string }[];
  };
  manifest.entries[0].approvedHash = state.entries[0].hash;
  await writeFile(location, JSON.stringify(manifest));
  expect((await service.read('p', scope)).entries[0].validation).toBe(
    'pending',
  );
});

it('copies eight retained documents without changing their rows or earlier versions', async () => {
  database.db
    .insert(projectResources)
    .values({
      id: 'board',
      projectId: 'p',
      name: 'Documents',
      type: 'deliverable_board',
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  database.db
    .insert(projectWorkspaces)
    .values({
      id: 'workspace',
      projectId: 'p',
      name: 'Local',
      path: root,
      primary: true,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  const settings = {
    getStringSetting: (key: string) =>
      key === SECURITY_SETTING_KEYS.workspaceRoots ? root : '',
    getSetting: () => ({ value: '' }),
    onChange: () => () => {},
  } as unknown as SettingsService;
  const identities = new IdentityService(database.db);
  const deliverables = new DeliverablesService(
    database.db,
    new FilesService(settings, database.db),
    identities,
    new ActiveFoldersService(database.db),
  );
  const organization = new DocumentOrganizationService(
    database.db,
    deliverables,
    identities,
  );
  service = new DocumentLibraryService(
    database.db,
    {
      list: () => [
        {
          id: 'copy',
          name: 'My copy',
          ownerAgentIds: ['agent'],
          sourceType: 'git',
          sourceEnabled: true,
          state: 'ready',
          accessMode: 'read_write',
        },
      ],
    } as unknown as WorkspaceCopiesService,
    {
      directory: () => Promise.resolve(repo),
    } as unknown as WorkspaceGitService,
    deliverables,
    organization,
    {
      mutate: (operation: () => Promise<unknown>) => operation(),
    } as GitMutationGateService,
  );
  try {
    const item = await deliverables.create('p', 'board', {
      title: 'Club documents',
    });
    for (let index = 0; index < 8; index++) {
      async function* upload() {
        await Promise.resolve();
        yield {
          filename: `document-${index}.pdf`,
          stream: Readable.from(Buffer.from([0, 255, index, 10])),
        };
      }
      await deliverables.uploadDocuments('p', 'board', item.id, upload(), {});
    }
    const originalDocuments = database.db
      .select()
      .from(projectDeliverableDocuments)
      .all();
    const originalVersions = database.db
      .select()
      .from(projectDeliverableDocumentVersions)
      .all();
    let state = await service.mutate('p', {
      ...scope,
      revision: null,
      action: 'initialize',
    });
    state = await service.mutate('p', {
      ...scope,
      revision: state.revision,
      action: 'import',
      boardId: 'board',
      deliverableId: item.id,
    });
    expect(state.entries[0].files).toHaveLength(8);
    for (const file of state.entries[0].files)
      expect(file.sha256).toBe(
        originalVersions.find((version) => version.fileName === file.name)
          ?.sha256,
      );
    expect(
      database.db.select().from(projectDeliverableDocuments).all(),
    ).toEqual(originalDocuments);
    expect(
      database.db.select().from(projectDeliverableDocumentVersions).all(),
    ).toEqual(originalVersions);
    await expect(
      service.mutate('p', {
        ...scope,
        revision: state.revision,
        action: 'import',
        boardId: 'board',
        deliverableId: item.id,
      }),
    ).rejects.toThrow('ALREADY_IMPORTED');
  } finally {
    organization.onModuleDestroy();
  }
});

it('keeps Git documents readable after an old business binding was removed', async () => {
  let state = await service.mutate('p', {
    ...scope,
    revision: null,
    action: 'initialize',
  });
  state = await service.mutate('p', {
    ...scope,
    revision: state.revision,
    action: 'create',
    title: 'Retained files',
    kind: 'folder',
  });
  database.db
    .insert(projectResources)
    .values({
      id: 'former-board',
      projectId: 'p',
      name: 'Former source',
      type: 'deliverable_board',
      config: {
        documentEntryBindings: { [state.entries[0].id]: 'removed-deliverable' },
      },
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  expect((await service.read('p', scope)).entries[0].business).toBeNull();
});
