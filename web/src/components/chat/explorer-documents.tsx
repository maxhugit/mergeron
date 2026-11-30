import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  Package,
  Plus,
  List,
  Tags,
  RefreshCw,
  MoreVertical,
  GitBranch,
  HardDrive,
  History,
  Download,
  CheckCircle2,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { translationKey } from '@/locales/translation-key';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import { usePlatformSession } from '@/lib/platform-session';
import { useAgentDocumentView } from '@/hooks/use-agent-document-view';
import { useDeliverableBoards } from '@/hooks/use-deliverable-directory-aliases';
import {
  readLibrary,
  writeLibrary,
  libraryHistory,
  type LibraryEntry,
  type LibraryFile,
  type LibraryCommand,
  type LibraryState,
} from '@/lib/document-library-api';
import type { ProjectSummary } from '@/lib/projects-api';
import { DocumentEdit } from './document-text-editor';

/** One inventory, regardless of storage. A Git entry always belongs to this agent's copy. */
export function ExplorerDocuments({
  project,
  agentThreadId,
  onFile,
  revealPath,
  revealRequestId = 0,
}: {
  project: ProjectSummary;
  agentThreadId?: string;
  onFile: (path: string) => void;
  revealPath?: string | null;
  revealRequestId?: number;
}) {
  const { t } = useTranslation('workspaces');
  const session = usePlatformSession();
  const client = useQueryClient();
  const key = ['document-library', project.id, agentThreadId];
  const query = useQuery({
    queryKey: key,
    queryFn: () => readLibrary(project.id, agentThreadId!, ''),
    enabled: Boolean(agentThreadId),
    retry: false,
    refetchInterval: 15000,
  });
  const preference = useAgentDocumentView(
    session.data?.personId,
    agentThreadId,
  );
  const filterScope = JSON.stringify([
    session.data?.personId,
    project.id,
    agentThreadId,
  ]);
  const [filterState, setFilterState] = useState({
    scope: filterScope,
    folder: true,
    deliverable: true,
  });
  const filters =
    filterState.scope === filterScope
      ? filterState
      : { scope: filterScope, folder: true, deliverable: true };
  const visibleEntries = query.data?.entries.filter(
    (entry) => filters[entry.kind],
  );
  const selectedStyle =
    'aria-pressed:border-primary/40 aria-pressed:bg-primary/15 aria-pressed:text-primary aria-pressed:hover:bg-primary/20';
  const boards = useDeliverableBoards(project);
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const [dialog, setDialog] = useState<{
    kind: 'create' | 'update' | 'transfer' | 'tasks';
    entry?: LibraryEntry;
  } | null>(null);
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<'folder' | 'deliverable'>('folder');
  const [goal, setGoal] = useState('');
  const [storage, setStorage] = useState<'local' | 'git'>('local');
  const [labels, setLabels] = useState('');
  const [taskId, setTaskId] = useState('');
  const [boardId, setBoardId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const mutation = useMutation({
    mutationFn: (request: {
      project: string;
      agent: string;
      revision: string;
      command: LibraryCommand;
    }) =>
      writeLibrary(
        request.project,
        request.agent,
        '',
        request.revision,
        request.command,
      ),
    onSuccess: (data: LibraryState, request) => {
      client.setQueryData(
        ['document-library', request.project, request.agent],
        data,
      );
      setDialog(null);
      setError(null);
    },
    onError: (error: Error) => setError(error.message),
  });
  const request = (command: LibraryCommand) => ({
    project: project.id,
    agent: agentThreadId!,
    revision: query.data!.revision!,
    command,
  });
  const submit = (command: LibraryCommand) => mutation.mutate(request(command));
  const save = (command: LibraryCommand) =>
    mutation.mutateAsync(request(command));
  const writable =
    session.isAdministrator && !mutation.isPending && !query.isError;
  const open = (
    type: NonNullable<typeof dialog>['kind'],
    entry?: LibraryEntry,
  ) => {
    setTitle(entry?.title ?? '');
    setKind(entry?.kind ?? 'folder');
    setGoal(entry?.goal ?? '');
    setStorage(entry?.storage ?? 'local');
    setLabels(entry?.labels.join(', ') ?? '');
    setTaskId(entry?.business?.primaryTaskId ?? '');
    setBoardId(
      entry?.business?.boardId ??
        project.resources.find(
          (resource) => resource.type === 'deliverable_board',
        )?.id ??
        '',
    );
    setError(null);
    setDialog({ kind: type, entry });
  };
  const fileRow = (entry: LibraryEntry, file: LibraryFile) => (
    <div
      key={file.name}
      className="flex min-w-0 items-center gap-1 px-3 py-2 text-xs"
    >
      <FileText
        className="mr-1 size-4 shrink-0 text-primary"
        aria-hidden="true"
      />
      <button
        className="min-w-0 flex-1 truncate text-left hover:underline"
        title={file.name}
        disabled={!file.sha256}
        onClick={() => onFile(file.path)}
      >
        {file.name}
      </button>
      {entry.kind === 'deliverable' && (
        <span className="shrink-0 text-muted-foreground">
          V{file.currentVersionNumber ?? 1}
        </span>
      )}
      {!file.sha256 && <span role="status">{t('documentsMissing')}</span>}
      {entry.kind === 'deliverable' && (
        <FileHistory
          project={project.id}
          agent={agentThreadId!}
          entry={entry}
          file={file}
          writable={Boolean(writable && entry.writable)}
          restore={(content) =>
            save({
              action: 'write',
              entryId: entry.id,
              fileName: file.name,
              content,
              expectedHash: file.sha256,
            })
          }
        />
      )}
      {writable && entry.writable && (
        <DocumentEdit
          key={`${entry.id}:${file.name}`}
          project={project.id}
          agent={agentThreadId!}
          copy=""
          entry={entry}
          name={file.name}
          onSave={(content, hash) =>
            save({
              action: 'write',
              entryId: entry.id,
              fileName: file.name,
              content,
              expectedHash: hash,
            })
          }
        />
      )}
    </div>
  );
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="shrink-0 space-y-2 border-b p-3 text-xs">
        <p className="flex min-w-0 items-center gap-2 text-muted-foreground">
          <GitBranch className="size-3 shrink-0" />
          <span className="truncate" title={query.data?.copies[0]?.name}>
            {query.data?.copyId
              ? query.data.copies[0]?.name
              : t(
                  query.data?.gitAvailable
                    ? 'documentsNoAgentCopy'
                    : 'documentsLocalOnly',
                )}
          </span>
        </p>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon-sm"
            title={t('documentsRefresh')}
            aria-label={t('documentsRefresh')}
            onClick={() => void query.refetch()}
          >
            <RefreshCw className="size-4" />
          </Button>
          {(['plain', 'labels'] as const).map((mode) => (
            <Button
              key={mode}
              variant="ghost"
              size="icon-sm"
              className={selectedStyle}
              title={t(mode === 'plain' ? 'documentsList' : 'documentsLabels')}
              aria-label={t(
                mode === 'plain' ? 'documentsList' : 'documentsLabels',
              )}
              aria-pressed={preference.mode === mode}
              onClick={() => preference.setMode(mode)}
            >
              {mode === 'plain' ? (
                <List className="size-4" />
              ) : (
                <Tags className="size-4" />
              )}
            </Button>
          ))}
          <span aria-hidden="true" className="mx-1 h-5 border-l" />
          {(['folder', 'deliverable'] as const).map((kind) => {
            const Icon = kind === 'folder' ? Folder : Package;
            const label = t(
              kind === 'folder'
                ? 'documentsFilterFolders'
                : 'documentsFilterDeliverables',
            );
            return (
              <Button
                key={kind}
                variant="ghost"
                size="icon-sm"
                className={selectedStyle}
                title={label}
                aria-label={label}
                aria-pressed={filters[kind]}
                onClick={() =>
                  setFilterState({ ...filters, [kind]: !filters[kind] })
                }
              >
                <Icon className="size-4" />
              </Button>
            );
          })}
          {writable && query.data && (
            <Button
              className="ml-auto"
              variant="outline"
              size="sm"
              onClick={() => open('create')}
            >
              <Plus className="mr-1 size-3" />
              {t('documentsNew')}
            </Button>
          )}
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {(error || query.error) && (
          <p role="alert" className="break-words p-2 text-xs text-destructive">
            {error ?? query.error?.message}
          </p>
        )}
        {query.isPending && agentThreadId && (
          <p role="status" className="p-2 text-xs">
            {t('documentsLoading')}
          </p>
        )}
        {query.data?.entries.length === 0 && (
          <p className="p-3 text-xs text-muted-foreground">
            {t('documentsEmpty')}
          </p>
        )}
        {!!query.data?.entries.length && visibleEntries?.length === 0 && (
          <p role="status" className="p-3 text-xs text-muted-foreground">
            {t('documentsFilteredEmpty')}
          </p>
        )}
        {visibleEntries?.map((entry) => {
          const Icon = entry.kind === 'folder' ? Folder : Package;
          const expanded =
            opened[entry.id] ??
            Boolean(
              revealRequestId &&
              revealPath &&
              entry.files.some((file) => file.path.startsWith(revealPath)),
            );
          const validation =
            entry.validation === 'approved'
              ? t('documentsValidationApproved')
              : entry.validation === 'outdated'
                ? t('documentsValidationOutdated')
                : t('documentsValidationPending');
          return (
            <section key={entry.id} className="mb-2 min-w-0 rounded-xl border">
              <div className="flex min-w-0 items-center gap-2 p-2">
                <Icon
                  className="size-4 shrink-0 text-primary"
                  aria-label={t(
                    entry.kind === 'folder'
                      ? 'documentsFolder'
                      : 'documentsDeliverable',
                  )}
                />
                <button
                  className="min-w-0 flex-1 text-left"
                  aria-expanded={expanded}
                  onClick={() =>
                    setOpened((previous) => ({
                      ...previous,
                      [entry.id]: !expanded,
                    }))
                  }
                >
                  <span className="block truncate text-sm" title={entry.title}>
                    {entry.title}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {entry.readIssue
                      ? t('documentsReadIssueLabel')
                      : t('documentsCount', { count: entry.files.length })}
                  </span>
                </button>
                <span
                  className="shrink-0 text-muted-foreground"
                  title={t(
                    entry.storage === 'git'
                      ? 'documentsInGit'
                      : 'documentsInLocal',
                  )}
                  aria-label={t(
                    entry.storage === 'git'
                      ? 'documentsInGit'
                      : 'documentsInLocal',
                  )}
                >
                  {entry.storage === 'git' ? (
                    <GitBranch className="size-3.5" />
                  ) : (
                    <HardDrive className="size-3.5" />
                  )}
                </span>
                {entry.kind === 'deliverable' && (
                  <span title={validation} aria-label={validation}>
                    <CheckCircle2
                      className={`size-4 ${entry.validation === 'approved' ? 'text-emerald-500' : 'text-muted-foreground'}`}
                    />
                  </span>
                )}
                {expanded ? (
                  <ChevronDown className="size-3 shrink-0" />
                ) : (
                  <ChevronRight className="size-3 shrink-0" />
                )}
                {writable && (
                  <Popover>
                    <PopoverTrigger asChild>
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label={t('documentsActions', {
                          title: entry.title,
                        })}
                      >
                        <MoreVertical className="size-4" />
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent
                      className="grid w-60 gap-1"
                      aria-describedby={undefined}
                    >
                      <Button
                        variant="ghost"
                        disabled={!entry.writable || !entry.available}
                        onClick={() => open('update', entry)}
                      >
                        {t('documentsProperties')}
                      </Button>
                      {query.data?.gitAvailable && (
                        <Button
                          variant="ghost"
                          disabled={
                            !entry.writable ||
                            !entry.available ||
                            (entry.storage === 'local' && !query.data?.copyId)
                          }
                          onClick={() => {
                            open('transfer', entry);
                            setStorage(
                              entry.storage === 'git' ? 'local' : 'git',
                            );
                          }}
                        >
                          {t(
                            entry.storage === 'git'
                              ? 'documentsMoveLocal'
                              : 'documentsMoveGit',
                          )}
                        </Button>
                      )}
                      {entry.kind === 'deliverable' && (
                        <>
                          <Button
                            variant="ghost"
                            disabled={!entry.writable || !entry.available}
                            onClick={() => open('tasks', entry)}
                          >
                            {t('documentsTasks')}
                          </Button>
                          <Button
                            variant="ghost"
                            disabled={
                              !entry.writable ||
                              !entry.files.length ||
                              entry.files.some((file) => !file.sha256) ||
                              Boolean(entry.nestedDirectories.length)
                            }
                            onClick={() =>
                              submit({
                                action: 'approve',
                                entryId: entry.id,
                                hash: entry.hash,
                              })
                            }
                          >
                            {t('documentsApprove')}
                          </Button>
                        </>
                      )}
                      {entry.writable && (
                        <label className="cursor-pointer rounded px-3 py-2 text-sm hover:bg-accent">
                          {t('documentsUpload')}
                          <input
                            className="sr-only"
                            type="file"
                            onChange={async (event) => {
                              const file = event.target.files?.[0];
                              if (!file) return;
                              if (file.size > 20 * 1024 * 1024) {
                                setError(t('documentsTooLarge'));
                                return;
                              }
                              const content = await fileBase64(file);
                              submit({
                                action: 'write',
                                entryId: entry.id,
                                fileName: file.name,
                                content,
                                expectedHash:
                                  entry.files.find(
                                    (item) => item.name === file.name,
                                  )?.sha256 ?? null,
                              });
                            }}
                          />
                        </label>
                      )}
                    </PopoverContent>
                  </Popover>
                )}
              </div>
              {!entry.available && (
                <p
                  role="status"
                  className="break-words border-t px-3 py-2 text-xs text-muted-foreground"
                >
                  {entry.readIssue
                    ? t(
                        translationKey(
                          `documentsReadIssues.${entry.readIssue}`,
                        ),
                      )
                    : t('documentsMissingInCopy')}
                </p>
              )}
              {expanded && (
                <div className="border-t">
                  {entry.kind === 'deliverable' && entry.goal && (
                    <p className="break-words px-3 py-2 text-xs text-muted-foreground">
                      {entry.goal}
                    </p>
                  )}
                  {(preference.mode === 'labels'
                    ? [...entry.labels, '']
                    : ['']
                  ).map((label) => {
                    const files = entry.files.filter(
                      (file) =>
                        preference.mode !== 'labels' ||
                        (label
                          ? file.labels.includes(label)
                          : file.labels.length === 0),
                    );
                    return !files.length ? null : preference.mode ===
                      'labels' ? (
                      <details key={label} className="border-t text-xs">
                        <summary className="cursor-pointer px-3 py-2">
                          {label || t('documentsNoLabel')} · {files.length}
                        </summary>
                        {files.map((file) => fileRow(entry, file))}
                      </details>
                    ) : (
                      <div key={label}>
                        {files.map((file) => fileRow(entry, file))}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          );
        })}
      </div>
      <Dialog
        open={Boolean(dialog)}
        onOpenChange={(open) => {
          if (!open && !mutation.isPending) setDialog(null);
        }}
      >
        <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-lg">
          <DialogTitle>
            {t(
              dialog?.kind === 'transfer'
                ? 'documentsStorage'
                : dialog?.kind === 'tasks'
                  ? 'documentsTasks'
                  : 'documentsProperties',
            )}
          </DialogTitle>
          <DialogDescription>
            {t(
              dialog?.kind === 'transfer'
                ? 'documentsTransferDescription'
                : 'documentsUnifiedDescription',
            )}
          </DialogDescription>
          {dialog?.kind === 'transfer' ? (
            <>
              <p className="break-words text-sm">
                {dialog.entry?.title} →{' '}
                {t(storage === 'git' ? 'documentsInGit' : 'documentsInLocal')}
              </p>
              <p className="text-xs text-muted-foreground">
                {t('documentsTransferHistory')}
              </p>
            </>
          ) : dialog?.kind === 'tasks' ? (
            <div className="grid gap-3 text-xs">
              <label className="grid gap-1">
                {t('documentsBoard')}
                <select
                  className="rounded border bg-background p-2"
                  value={boardId}
                  disabled={Boolean(dialog.entry?.business)}
                  onChange={(event) => setBoardId(event.target.value)}
                >
                  {project.resources
                    .filter((resource) => resource.type === 'deliverable_board')
                    .map((resource) => (
                      <option key={resource.id} value={resource.id}>
                        {resource.name}
                      </option>
                    ))}
                </select>
              </label>
              <label className="grid gap-1">
                {t('documentsTasks')}
                <select
                  className="rounded border bg-background p-2"
                  value={taskId}
                  onChange={(event) => setTaskId(event.target.value)}
                >
                  <option value="">{t('documentsNoTask')}</option>
                  {boards
                    .find(
                      (_, index) =>
                        project.resources.filter(
                          (resource) => resource.type === 'deliverable_board',
                        )[index]?.id === boardId,
                    )
                    ?.data?.tasks.filter((task) => task.parentTaskId === null)
                    .map((task) => (
                      <option key={task.id} value={task.id}>
                        {task.title}
                      </option>
                    ))}
                </select>
              </label>
            </div>
          ) : (
            <>
              <label className="grid gap-1 text-xs">
                {t('documentsTitle')}
                <input
                  className="rounded border bg-background p-2"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  maxLength={160}
                />
              </label>
              <label className="grid gap-1 text-xs">
                {t('documentsType')}
                <select
                  className="rounded border bg-background p-2"
                  value={kind}
                  onChange={(event) =>
                    setKind(event.target.value as typeof kind)
                  }
                >
                  <option value="folder">{t('documentsFolder')}</option>
                  <option value="deliverable">
                    {t('documentsDeliverable')}
                  </option>
                </select>
              </label>
              {kind === 'deliverable' && (
                <label className="grid gap-1 text-xs">
                  {t('documentsGoal')}
                  <textarea
                    className="min-h-24 rounded border bg-background p-2"
                    value={goal}
                    onChange={(event) => setGoal(event.target.value)}
                  />
                </label>
              )}
              {dialog?.kind === 'create' && (
                <label className="grid gap-1 text-xs">
                  {t('documentsStorage')}
                  <select
                    className="rounded border bg-background p-2"
                    value={storage}
                    onChange={(event) =>
                      setStorage(event.target.value as typeof storage)
                    }
                  >
                    <option value="local">{t('documentsInLocal')}</option>
                    {query.data?.gitAvailable && (
                      <option value="git" disabled={!query.data.copyId}>
                        {t('documentsInGit')}
                      </option>
                    )}
                  </select>
                </label>
              )}
              {dialog?.kind === 'update' && (
                <>
                  <label className="grid gap-1 text-xs">
                    {t('documentsLabelsComma')}
                    <input
                      className="rounded border bg-background p-2"
                      value={labels}
                      onChange={(event) => setLabels(event.target.value)}
                    />
                  </label>
                  {dialog.entry?.files.map((file) => (
                    <label
                      key={file.name}
                      className="grid min-w-0 gap-1 text-xs"
                    >
                      <span className="truncate">{file.name}</span>
                      <input
                        className="rounded border bg-background p-2"
                        defaultValue={file.labels.join(', ')}
                        name={`labels:${file.name}`}
                      />
                    </label>
                  ))}
                </>
              )}
            </>
          )}
          {error && (
            <p role="alert" className="break-words text-xs text-destructive">
              {error}
            </p>
          )}
          <Button
            disabled={
              mutation.isPending ||
              (['create', 'update'].includes(dialog?.kind ?? '') &&
                !title.trim())
            }
            onClick={(event) => {
              const fileLabels = Object.fromEntries(
                Array.from(
                  event.currentTarget
                    .closest('[role="dialog"]')
                    ?.querySelectorAll<HTMLInputElement>(
                      'input[name^="labels:"]',
                    ) ?? [],
                ).map((input) => [
                  input.name.slice(7),
                  splitLabels(input.value),
                ]),
              );
              if (dialog?.kind === 'transfer')
                submit({
                  action: 'transfer',
                  entryId: dialog.entry?.id,
                  storage,
                });
              else if (dialog?.kind === 'tasks')
                submit({
                  action: 'linkTask',
                  entryId: dialog.entry?.id,
                  boardId,
                  primaryTaskId: taskId || null,
                  expectedBusinessVersion: dialog.entry?.business?.version,
                });
              else
                submit({
                  action: dialog?.kind === 'create' ? 'create' : 'update',
                  entryId: dialog?.entry?.id,
                  title,
                  kind,
                  goal: kind === 'folder' ? '' : goal,
                  ...(dialog?.kind === 'create'
                    ? { storage }
                    : { labels: splitLabels(labels), fileLabels }),
                });
            }}
          >
            {t(
              dialog?.kind === 'transfer'
                ? 'documentsTransferConfirm'
                : 'documentsSave',
            )}
          </Button>
        </DialogContent>
      </Dialog>
    </div>
  );
}
const splitLabels = (value: string) => [
  ...new Set(
    value
      .split(',')
      .map((label) => label.trim())
      .filter(Boolean),
  ),
];
async function fileBase64(file: File) {
  let content = '';
  for (const byte of new Uint8Array(await file.arrayBuffer()))
    content += String.fromCharCode(byte);
  return btoa(content);
}
function FileHistory({
  project,
  agent,
  entry,
  file,
  writable,
  restore,
}: {
  project: string;
  agent: string;
  entry: LibraryEntry;
  file: LibraryFile;
  writable: boolean;
  restore: (content: string) => Promise<unknown>;
}) {
  const { t } = useTranslation('workspaces');
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const history = useQuery({
    queryKey: [
      'document-history',
      project,
      agent,
      entry.id,
      file.name,
      file.sha256,
    ],
    queryFn: () => libraryHistory(project, agent, '', entry.id, file.name),
    enabled: open,
    retry: false,
  });
  const retained = file.versions?.length
    ? file.versions
    : Array.isArray(history.data)
      ? history.data.map((hash, index) => ({
          number: index + 1,
          sha256: hash,
          createdAt: 0,
          author: '',
          comment: '',
        }))
      : [];
  const versions =
    file.sha256 && retained.at(-1)?.sha256 !== file.sha256
      ? [
          ...retained,
          {
            number: file.currentVersionNumber ?? retained.length + 1,
            sha256: file.sha256,
            createdAt: 0,
            author: '',
            comment: '',
          },
        ]
      : retained;
  return (
    <>
      <Button
        size="icon"
        variant="ghost"
        aria-label={t('documentsFileHistory', { name: file.name })}
        onClick={() => {
          setOpen(true);
          setError('');
        }}
      >
        <History className="size-3.5" />
      </Button>
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if (!pending) setOpen(value);
        }}
      >
        <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-lg">
          <DialogTitle className="break-all">{file.name}</DialogTitle>
          <DialogDescription>
            {t('documentsHistoryDescription')}
          </DialogDescription>
          {!versions.length && (
            <p className="text-xs">{t('documentsNoHistory')}</p>
          )}
          {[...versions].reverse().map((version) => (
            <div
              key={`${version.number}:${version.sha256}`}
              className="flex min-w-0 items-center gap-2 border-t py-2 text-xs"
            >
              <div className="min-w-0 flex-1">
                <p>
                  V{version.number}
                  {version.sha256 === file.sha256 &&
                  version.number ===
                    (file.currentVersionNumber ?? versions.at(-1)?.number)
                    ? ` · ${t('documentsCurrentVersion')}`
                    : ''}
                </p>
                <p className="truncate text-muted-foreground">
                  {version.author}
                </p>
                <p className="break-words text-muted-foreground">
                  {version.comment}
                </p>
              </div>
              <Button
                size="icon"
                variant="ghost"
                aria-label={`${t('documentsDownloadVersion')} V${version.number}`}
                disabled={pending}
                onClick={async () => {
                  setPending(true);
                  try {
                    const data = await libraryHistory(
                      project,
                      agent,
                      '',
                      entry.id,
                      file.name,
                      version.sha256,
                    );
                    if (Array.isArray(data))
                      throw Error('Invalid document version');
                    const bytes = Uint8Array.from(
                      atob(data.content),
                      (character) => character.charCodeAt(0),
                    );
                    const url = URL.createObjectURL(new Blob([bytes]));
                    const link = document.createElement('a');
                    link.href = url;
                    link.download = data.name;
                    link.click();
                    setTimeout(() => URL.revokeObjectURL(url), 1000);
                  } catch (error) {
                    setError((error as Error).message);
                  } finally {
                    setPending(false);
                  }
                }}
              >
                <Download className="size-3.5" />
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={
                  pending || !writable || version.sha256 === file.sha256
                }
                onClick={async () => {
                  setPending(true);
                  try {
                    const data = await libraryHistory(
                      project,
                      agent,
                      '',
                      entry.id,
                      file.name,
                      version.sha256,
                    );
                    if (Array.isArray(data))
                      throw Error('Invalid document version');
                    await restore(data.content);
                    setOpen(false);
                  } catch (error) {
                    setError((error as Error).message);
                  } finally {
                    setPending(false);
                  }
                }}
              >
                {t('documentsRestore')}
              </Button>
            </div>
          ))}
          {(error || history.error) && (
            <p role="alert" className="break-words text-xs text-destructive">
              {error || history.error?.message}
            </p>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
