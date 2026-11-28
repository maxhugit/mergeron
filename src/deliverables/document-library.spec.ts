import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  symlink,
  rm,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DocumentLibraryStore, librarySchema } from './document-library';
import { digest } from './git-deliverables-format';
let root: string;
let store: DocumentLibraryStore;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'document-library-'));
  store = new DocumentLibraryStore(root);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
it('recognizes the same library after reopening a checkout and sees external files', async () => {
  const { library } = await store.read();
  const entry = store.add(library, {
    title: 'Pièces de référence',
    kind: 'folder',
    goal: '',
  });
  await store.write(
    library,
    entry.id,
    'photo.png',
    Buffer.from([0, 255, 44]),
    null,
  );
  await store.save(library, null);
  const reopened = new DocumentLibraryStore(root);
  const state = await reopened.read();
  const item = await reopened.inspect(state.library, state.library.entries[0]);
  expect(item.files).toMatchObject([
    { name: 'photo.png', size: 3, sha256: digest(Buffer.from([0, 255, 44])) },
  ]);
  expect(item.validation).toBe('not_required');
  expect(
    await readFile(join(root, 'documents-projet', entry.id, 'photo.png')),
  ).toEqual(Buffer.from([0, 255, 44]));
});
it('refuses stale text edits and stale manifest edits without overwriting either', async () => {
  const { library } = await store.read();
  const entry = store.add(library, {
    title: 'Devis',
    kind: 'deliverable',
    goal: 'Valider le devis',
  });
  await store.write(
    library,
    entry.id,
    'devis.md',
    Buffer.from('original'),
    null,
  );
  const first = await store.save(library, null);
  await writeFile(
    join(root, 'documents-projet', entry.id, 'devis.md'),
    'agent edit',
  );
  await expect(
    store.write(
      library,
      entry.id,
      'devis.md',
      Buffer.from('stale edit'),
      digest('original'),
    ),
  ).rejects.toThrow('CHANGED');
  library.entries[0].title = 'Revised';
  await store.save(library, first);
  await expect(store.save(library, first)).rejects.toThrow('CHANGED');
  expect(
    await readFile(
      join(root, 'documents-projet', entry.id, 'devis.md'),
      'utf8',
    ),
  ).toBe('agent edit');
});
it('invalidates a content review when a file, goal or labels change', async () => {
  const { library } = await store.read();
  const entry = store.add(library, {
    title: 'Rapport',
    kind: 'deliverable',
    goal: 'Tester',
  });
  await store.write(
    library,
    entry.id,
    'rapport.md',
    Buffer.from('version 1'),
    null,
  );
  entry.files.push({ name: 'rapport.md', labels: [] });
  entry.approvedHash = (await store.inspect(library, entry)).hash;
  expect((await store.inspect(library, entry)).validation).toBe('approved');
  entry.goal = 'Autre objectif';
  expect((await store.inspect(library, entry)).validation).toBe('outdated');
  entry.goal = 'Tester';
  await store.write(
    library,
    entry.id,
    'rapport.md',
    Buffer.from('version 2'),
    digest('version 1'),
  );
  expect((await store.inspect(library, entry)).validation).toBe('outdated');
});
it('rejects symlink traversal and manifest path escapes', async () => {
  const { library } = await store.read();
  const entry = store.add(library, {
    title: 'Safe',
    kind: 'folder',
    goal: '',
  });
  await mkdir(join(root, 'documents-projet'));
  await symlink(tmpdir(), join(root, 'documents-projet', entry.id));
  await expect(
    store.write(library, entry.id, 'test.md', Buffer.from('no'), null),
  ).rejects.toThrow('UNSAFE_PATH');
  expect(() =>
    librarySchema.parse({ ...library, directory: '../outside' }),
  ).toThrow();
  expect(() =>
    librarySchema.parse({
      ...library,
      entries: [{ ...entry, id: '../escape' }],
    }),
  ).toThrow();
  expect(() =>
    librarySchema.parse({
      ...library,
      entries: [{ ...entry, files: [{ name: '../escape', labels: [] }] }],
    }),
  ).toThrow();
});
it('keeps missing registered files visible instead of silently dropping them', async () => {
  const { library } = await store.read();
  const entry = store.add(library, {
    title: 'Archive',
    kind: 'folder',
    goal: '',
  });
  entry.files.push({ name: 'missing.pdf', labels: [] });
  expect((await store.inspect(library, entry)).files).toMatchObject([
    { name: 'missing.pdf', sha256: null },
  ]);
});
