import { useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { page } from 'vitest/browser';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ExplorerDocuments } from './explorer-documents';
import type { ProjectSummary } from '@/lib/projects-api';
import type { LibraryState } from '@/lib/document-library-api';
import i18n, { i18nReady } from '@/i18n';
import '@/index.css';
const api = vi.hoisted(() => ({
  writes: vi.fn(),
  state: null as LibraryState | null,
}));
vi.mock('@/lib/platform-session', () => ({
  usePlatformSession: () => ({
    data: { personId: 'person' },
    isAdministrator: true,
  }),
}));
vi.mock('@/hooks/use-agent-document-view', () => ({
  useAgentDocumentView: function useMockDocumentView() {
    const [mode, setMode] = useState<'plain' | 'labels'>('plain');
    return { mode, setMode };
  },
}));
vi.mock('@/hooks/use-deliverable-directory-aliases', () => ({
  useDeliverableBoards: () => [],
}));
vi.mock('@/lib/document-library-api', () => ({
  readLibrary: () => Promise.resolve(api.state),
  writeLibrary: (...args: unknown[]) => {
    api.writes(...args);
    return Promise.resolve(api.state);
  },
  libraryHistory: () => Promise.resolve([]),
  readLibraryFile: () =>
    Promise.resolve({
      name: 'notes.md',
      content: btoa('original'),
      sha256: 'a'.repeat(64),
    }),
}));
const project = {
  id: 'project',
  name: 'Projet',
  resources: [],
} as unknown as ProjectSummary;
let client: QueryClient;
beforeEach(async () => {
  await i18nReady;
  await i18n.changeLanguage('fr');
  api.writes.mockReset();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  api.state = {
    revision: 'a'.repeat(64),
    directory: 'documents-projet',
    copyId: 'mine',
    writable: true,
    gitAvailable: true,
    copies: [
      { id: 'mine', name: 'Copie Git de cet agent · main', writable: true },
    ],
    entries: [
      {
        id: 'folder',
        title: 'Pièces de référence et documents complémentaires du projet',
        kind: 'folder',
        goal: '',
        labels: ['Références'],
        files: [
          {
            name: 'Photographie et attestation avec un nom très long.pdf',
            labels: ['Références'],
            sha256: 'b'.repeat(64),
            size: 20,
            path: '/fixture/photo.pdf',
          },
        ],
        hash: 'b'.repeat(64),
        validation: 'not_required',
        nestedDirectories: [],
        storage: 'local',
        available: true,
        writable: true,
      },
      {
        id: 'deliverable',
        title: 'Étude et validation',
        kind: 'deliverable',
        goal: 'Vérifier les pièces avant publication.',
        labels: [],
        files: [
          {
            name: 'notes.md',
            labels: [],
            sha256: 'a'.repeat(64),
            size: 8,
            path: '/fixture/notes.md',
          },
        ],
        hash: 'c'.repeat(64),
        validation: 'outdated',
        nestedDirectories: [],
        storage: 'local',
        available: true,
        writable: true,
      },
    ],
  };
});
afterEach(() => {
  cleanup();
  client.clear();
});
function fixture(width: number) {
  return render(
    <QueryClientProvider client={client}>
      <div
        className="dark flex h-[780px] bg-background text-foreground"
        style={{ width }}
      >
        <ExplorerDocuments
          project={project}
          agentThreadId="agent"
          onFile={vi.fn()}
        />
      </div>
    </QueryClientProvider>,
  );
}
for (const width of [1280, 390, 320])
  test(`renders folders and deliverables without overflow at ${width}px`, async () => {
    await page.viewport(width, 850);
    fixture(Math.min(width, 420));
    await screen.findByText('Étude et validation');
    expect(screen.queryByText('Dossiers existants')).toBeNull();
    expect(screen.queryByText('Livrables et historique existants')).toBeNull();
    expect(
      screen.queryByRole('combobox', { name: 'Emplacement des documents' }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole('button', { name: /^Pièces de référence et documents/ }),
    );
    fireEvent.click(
      screen.getByRole('button', { name: /Étude et validation 1 document/ }),
    );
    expect(
      screen.getByText('Vérifier les pièces avant publication.'),
    ).toBeVisible();
    // Folder files have neither a version badge nor document history.
    expect(screen.getAllByText('V1')).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /Historique/ })).toHaveLength(
      1,
    );
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      window.innerWidth,
    );
    await page.screenshot({
      path: `../../../.vitest-screenshots/documents-unified-${width}.png`,
    });
  });
test('filters folders and deliverables independently in both display modes', async () => {
  await page.viewport(390, 850);
  fixture(390);
  await screen.findByText('Étude et validation');
  const folders = screen.getByRole('button', { name: 'Afficher les dossiers' });
  const deliverables = screen.getByRole('button', {
    name: 'Afficher les livrables',
  });
  const list = screen.getByRole('button', { name: 'Liste' });
  const labels = screen.getByRole('button', { name: 'Étiquettes' });
  expect(folders).toHaveAttribute('aria-pressed', 'true');
  expect(deliverables).toHaveAttribute('aria-pressed', 'true');
  expect(list).toHaveAttribute('aria-pressed', 'true');
  expect(labels).toHaveAttribute('aria-pressed', 'false');
  fireEvent.click(folders);
  expect(screen.queryByText(/^Pièces de référence/)).toBeNull();
  expect(screen.getByText('Étude et validation')).toBeVisible();
  fireEvent.click(labels);
  expect(labels).toHaveAttribute('aria-pressed', 'true');
  expect(list).toHaveAttribute('aria-pressed', 'false');
  expect(folders).toHaveAttribute('aria-pressed', 'false');
  fireEvent.click(deliverables);
  expect(screen.queryByText('Étude et validation')).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent(
    'Aucun élément ne correspond aux filtres',
  );
  expect(api.writes).not.toHaveBeenCalled();
  fireEvent.click(folders);
  fireEvent.click(screen.getByRole('button', { name: /^Pièces de référence/ }));
  expect(screen.getByText('Références · 1')).toBeVisible();
  fireEvent.click(screen.getByText('Références · 1'));
  expect(
    screen.getByRole('button', {
      name: 'Photographie et attestation avec un nom très long.pdf',
    }),
  ).toBeVisible();
  await page.screenshot({
    path: '../../../.vitest-screenshots/documents-filters-labels-390.png',
  });
  fireEvent.click(list);
  expect(screen.queryByText('Références · 1')).toBeNull();
  expect(
    screen.getByRole('button', {
      name: 'Photographie et attestation avec un nom très long.pdf',
    }),
  ).toBeVisible();
  fireEvent.click(deliverables);
  expect(screen.getByText('Étude et validation')).toBeVisible();
  expect(folders).toHaveAttribute('aria-pressed', 'true');
  expect(deliverables).toHaveAttribute('aria-pressed', 'true');
});
test('writes a new folder into the explicitly selected agent copy', async () => {
  await page.viewport(1100, 850);
  fixture(420);
  await screen.findByText('Étude et validation');
  fireEvent.click(screen.getByRole('button', { name: 'Créer' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Titre' }), {
    target: { value: 'Nouveau dossier' },
  });
  fireEvent.change(
    screen.getByRole('combobox', { name: 'Stockage de cette entrée' }),
    { target: { value: 'git' } },
  );
  fireEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
  await waitFor(() =>
    expect(api.writes).toHaveBeenCalledWith(
      'project',
      'agent',
      '',
      'a'.repeat(64),
      expect.objectContaining({
        action: 'create',
        kind: 'folder',
        title: 'Nouveau dossier',
        storage: 'git',
      }),
    ),
  );
});
test('shows the observed current version when external bytes match an older retained version', async () => {
  const file = api.state!.entries[1].files[0];
  file.currentVersionNumber = 3;
  file.versions = [
    { number: 1, sha256: file.sha256!, createdAt: 1, author: '', comment: '' },
    {
      number: 2,
      sha256: 'b'.repeat(64),
      createdAt: 2,
      author: '',
      comment: '',
    },
  ];
  await page.viewport(1100, 850);
  fixture(420);
  fireEvent.click(
    await screen.findByRole('button', {
      name: /Étude et validation 1 document/,
    }),
  );
  fireEvent.click(
    screen.getByRole('button', { name: 'Historique de notes.md' }),
  );
  expect(await screen.findByText('V3 · Version actuelle')).toBeVisible();
  expect(screen.getByText('V1')).toBeVisible();
  expect(screen.queryByText('V1 · Version actuelle')).toBeNull();
});

for (const width of [1280, 390, 320])
  test(`keeps other documents visible when one folder cannot be read at ${width}px`, async () => {
    const entry = api.state!.entries[0];
    entry.files = [];
    entry.available = false;
    entry.writable = false;
    entry.readIssue = 'tooManyFiles';
    await page.viewport(width, 850);
    fixture(Math.min(width, 420));
    expect(
      await screen.findByText(/Ce dossier dépasse la limite de 1 000 fichiers/),
    ).toBeVisible();
    expect(screen.getByText('Étude et validation')).toBeVisible();
    expect(screen.queryByText('DOCUMENT_LIBRARY_TOO_MANY_FILES')).toBeNull();
    expect(
      screen.queryByText(/Cette entrée est absente de votre copie Git/),
    ).toBeNull();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      window.innerWidth,
    );
    await page.screenshot({
      path: `../../../.vitest-screenshots/documents-folder-issue-${width}.png`,
    });
  });
