import { useState, type ReactNode } from 'react';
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
  CheckCircle2,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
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
  readLibraryFile,
  writeLibrary,
  type LibraryEntry,
  type LibraryState,
  type LibraryCommand,
} from '@/lib/document-library-api';
import type { ProjectSummary } from '@/lib/projects-api';

/** Files are read and written through the selected library, never a sync projection. */
export function ExplorerDocuments({
  project,
  agentThreadId,
  legacyFolders,
  legacyDeliverables,
  onFile,
}: {
  project: ProjectSummary;
  agentThreadId?: string;
  legacyFolders: ReactNode;
  legacyDeliverables: ReactNode;
  onFile: (path: string) => void;
}) {
  const { t } = useTranslation('workspaces');
  const session = usePlatformSession();
  const [selectedCopy, setCopy] = useState<string | null>(null);
  const initialLocation = useQuery({
    queryKey: ['document-library-location', project.id, agentThreadId],
    queryFn: () => readLibrary(project.id, agentThreadId!, ''),
    enabled: Boolean(agentThreadId),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const copy =
    selectedCopy ??
    (!initialLocation.data?.revision &&
    initialLocation.data?.copies.length === 1
      ? initialLocation.data.copies[0].id
      : '');
  const scope = JSON.stringify([project.id, agentThreadId, copy]);
  const preference = useAgentDocumentView(
    session.data?.personId,
    agentThreadId,
  );
  const client = useQueryClient();
  const key = ['document-library', project.id, agentThreadId, copy];
  const query = useQuery({
    queryKey: key,
    queryFn: () => readLibrary(project.id, agentThreadId!, copy),
    enabled: Boolean(agentThreadId),
    retry: false,
    refetchInterval: 15000,
  });
  const locations =
    query.data?.copies ??
    client.getQueryData<LibraryState>([
      'document-library',
      project.id,
      agentThreadId,
      '',
    ])?.copies ??
    [];
  const boards = useDeliverableBoards(project);
  const [dialog, setDialog] = useState<{
    scope: string;
    kind: 'initialize' | 'create' | 'update' | 'import' | 'tasks';
    entry?: LibraryEntry;
  } | null>(null);
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<'folder' | 'deliverable'>('folder');
  const [goal, setGoal] = useState('');
  const [labels, setLabels] = useState('');
  const [taskId, setTaskId] = useState('');
  const [taskBoard, setTaskBoard] = useState('');
  const [directory, setDirectory] = useState('documents-projet');
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const mutation = useMutation({
    mutationFn: (request: {
      project: string;
      agent: string;
      copy: string;
      revision: string | null;
      command: LibraryCommand;
    }) =>
      writeLibrary(
        request.project,
        request.agent,
        request.copy,
        request.revision,
        request.command,
      ),
    onSuccess: (data: LibraryState, request) => {
      client.setQueryData(
        ['document-library', request.project, request.agent, request.copy],
        data,
      );
      if (
        JSON.stringify([request.project, request.agent, request.copy]) === scope
      ) {
        setDialog(null);
        setError(null);
      }
    },
    onError: (error: Error, request) => {
      if (
        JSON.stringify([request.project, request.agent, request.copy]) === scope
      )
        setError(error.message);
    },
  });
  const request = (command: LibraryCommand) => ({
    project: project.id,
    agent: agentThreadId!,
    copy,
    revision: query.data!.revision,
    command,
  });
  const submit = (command: LibraryCommand) => mutation.mutate(request(command));
  const submitAsync = (command: LibraryCommand) =>
    mutation.mutateAsync(request(command));
  const writable =
    session.isAdministrator &&
    query.data?.writable &&
    !query.isError &&
    !mutation.isPending;
  const open = (
    kind: NonNullable<typeof dialog>['kind'],
    entry?: LibraryEntry,
  ) => {
    setTaskId(entry?.business?.primaryTaskId ?? '');
    setTaskBoard(
      entry?.business?.boardId ??
        project.resources.find(
          (resource) => resource.type === 'deliverable_board',
        )?.id ??
        '',
    );
    setTitle(entry?.title ?? '');
    setKind(entry?.kind ?? 'folder');
    setGoal(entry?.goal ?? '');
    setLabels(entry?.labels.join(', ') ?? '');
    setError(null);
    setDialog({ scope, kind, entry });
  };
  const row = (entry: LibraryEntry, file: LibraryEntry['files'][number]) => (
    <div
      key={file.name}
      className="flex min-w-0 items-center gap-2 px-3 py-2 text-xs"
    >
      <FileText className="size-4 shrink-0 text-primary" aria-hidden="true" />
      <button
        className="min-w-0 flex-1 truncate text-left hover:underline"
        title={file.name}
        disabled={!file.sha256}
        onClick={() => onFile(file.path)}
      >
        {file.name}
      </button>
      {!file.sha256 && <span role="status">{t('documentsMissing')}</span>}
      {writable && (
        <DocumentEdit
          project={project.id}
          agent={agentThreadId!}
          copy={copy}
          entry={entry}
          name={file.name}
          onSave={(content, expectedHash) =>
            submitAsync({
              action: 'write',
              entryId: entry.id,
              fileName: file.name,
              content,
              expectedHash,
            })
          }
        />
      )}
    </div>
  );
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="space-y-2 border-b p-3 text-xs">
        <label className="grid gap-1">
          {t('documentsLocation')}
          <select
            className="w-full min-w-0 rounded border bg-background p-2"
            value={copy}
            disabled={mutation.isPending}
            onChange={(event) => {
              setCopy(event.target.value);
              setError(null);
            }}
          >
            <option value="">{t('documentsLocal')}</option>
            {locations.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
                {item.writable ? '' : ` · ${t('documentsReadOnly')}`}
              </option>
            ))}
          </select>
        </label>
        {query.data?.revision && (
          <p className="break-all text-muted-foreground">
            {query.data.directory}/ ·{' '}
            {t(copy ? 'documentsDirectGit' : 'documentsLocal')}
          </p>
        )}
        <div className="flex items-center gap-1">
          <Button
            size="icon"
            variant="ghost"
            aria-label={t('documentsRefresh')}
            onClick={() => void query.refetch()}
          >
            <RefreshCw className="size-4" />
          </Button>
          {(['plain', 'labels'] as const).map((mode) => (
            <Button
              key={mode}
              size="icon"
              variant="ghost"
              aria-label={t(
                mode === 'plain' ? 'documentsList' : 'documentsLabels',
              )}
              aria-pressed={preference.mode === mode}
              onClick={() => void preference.setMode(mode)}
            >
              {mode === 'plain' ? (
                <List className="size-4" />
              ) : (
                <Tags className="size-4" />
              )}
            </Button>
          ))}
          {writable && (
            <Button
              size="sm"
              variant="outline"
              className="ml-auto"
              onClick={() =>
                open(query.data?.revision ? 'create' : 'initialize')
              }
            >
              <Plus className="mr-1 size-3" />
              {t(query.data?.revision ? 'documentsNew' : 'documentsActivate')}
            </Button>
          )}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {(query.error || error) && (
          <p role="alert" className="break-words p-2 text-xs text-destructive">
            {error ?? query.error?.message}
          </p>
        )}
        {query.isPending && agentThreadId && (
          <p role="status" className="p-2 text-xs">
            {t('documentsLoading')}
          </p>
        )}
        {query.data?.entries.map((entry) => {
          const Icon = entry.kind === 'folder' ? Folder : Package;
          const isOpen = opened[scope + entry.id] ?? false;
          const groups =
            preference.mode === 'labels' ? [...entry.labels, ''] : [''];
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
                  aria-expanded={isOpen}
                  onClick={() =>
                    setOpened((previous) => ({
                      ...previous,
                      [scope + entry.id]: !isOpen,
                    }))
                  }
                >
                  <span className="block truncate text-sm" title={entry.title}>
                    {entry.title}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {t('documentsCount', { count: entry.files.length })}
                  </span>
                </button>
                {entry.kind === 'deliverable' && (
                  <span
                    className="shrink-0"
                    title={t(
                      entry.validation === 'approved'
                        ? 'documentsValidationApproved'
                        : entry.validation === 'outdated'
                          ? 'documentsValidationOutdated'
                          : 'documentsValidationPending',
                    )}
                    aria-label={t(
                      entry.validation === 'approved'
                        ? 'documentsValidationApproved'
                        : entry.validation === 'outdated'
                          ? 'documentsValidationOutdated'
                          : 'documentsValidationPending',
                    )}
                  >
                    <CheckCircle2
                      className={`size-4 ${entry.validation === 'approved' ? 'text-emerald-500' : 'text-muted-foreground'}`}
                    />
                  </span>
                )}
                {isOpen ? (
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
                    <PopoverContent className="grid w-56 gap-1">
                      <Button
                        variant="ghost"
                        onClick={() => open('update', entry)}
                      >
                        {t('documentsProperties')}
                      </Button>
                      {entry.kind === 'deliverable' && (
                        <Button
                          variant="ghost"
                          onClick={() =>
                            submit({
                              action: 'approve',
                              entryId: entry.id,
                              hash: entry.hash,
                            })
                          }
                          disabled={
                            !entry.files.length ||
                            entry.files.some((file) => !file.sha256)
                          }
                        >
                          {t('documentsApprove')}
                        </Button>
                      )}
                      {entry.kind === 'deliverable' && (
                        <Button
                          variant="ghost"
                          onClick={() => open('tasks', entry)}
                        >
                          {t('documentsTasks')}
                        </Button>
                      )}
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
                    </PopoverContent>
                  </Popover>
                )}
              </div>
              {isOpen && (
                <div className="border-t">
                  {entry.kind === 'deliverable' && entry.goal && (
                    <p className="break-words px-3 py-2 text-xs text-muted-foreground">
                      {entry.goal}
                    </p>
                  )}
                  {groups.map((label) => {
                    const files = entry.files.filter(
                      (file) =>
                        preference.mode !== 'labels' ||
                        (label
                          ? file.labels.includes(label)
                          : file.labels.length === 0),
                    );
                    if (!files.length) return null;
                    return preference.mode === 'labels' ? (
                      <details key={label} className="border-t text-xs">
                        <summary className="cursor-pointer px-3 py-2">
                          {label || t('documentsNoLabel')} · {files.length}
                        </summary>
                        {files.map((file) => row(entry, file))}
                      </details>
                    ) : (
                      <div key={label}>
                        {files.map((file) => row(entry, file))}
                      </div>
                    );
                  })}
                  {entry.nestedDirectories.length > 0 && (
                    <p
                      role="status"
                      className="break-words p-3 text-xs text-muted-foreground"
                    >
                      {t('documentsNested', {
                        names: entry.nestedDirectories.join(', '),
                      })}
                    </p>
                  )}
                </div>
              )}
            </section>
          );
        })}
        <details
          className="mt-2 rounded border p-2 text-xs"
          open={!query.data?.revision}
        >
          <summary className="cursor-pointer">{t('documentsExisting')}</summary>
          <p className="py-2 text-muted-foreground">
            {t('documentsPreserved')}
          </p>
          {writable && query.data?.revision && (
            <Button size="sm" variant="outline" onClick={() => open('import')}>
              {t('documentsImport')}
            </Button>
          )}
          <details className="mt-2">
            <summary>{t('documentsFoldersExisting')}</summary>
            <div className="flex h-80 min-h-0 flex-col">{legacyFolders}</div>
          </details>
          <details className="mt-2">
            <summary>{t('documentsDeliverablesExisting')}</summary>
            <div className="flex h-96 min-h-0 flex-col">
              {legacyDeliverables}
            </div>
          </details>
        </details>
      </div>
      <Dialog
        open={dialog?.scope === scope}
        onOpenChange={(value) => {
          if (!value && !mutation.isPending) setDialog(null);
        }}
      >
        <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-lg">
          <DialogTitle>
            {t(
              dialog?.kind === 'initialize'
                ? 'documentsActivate'
                : dialog?.kind === 'import'
                  ? 'documentsImport'
                  : 'documentsProperties',
            )}
          </DialogTitle>
          <DialogDescription>
            {t('documentsDirectDescription')}
          </DialogDescription>
          {dialog?.kind === 'initialize' ? (
            <label className="grid gap-1 text-xs">
              {t('documentsRoot')}
              <input
                className="rounded border bg-background p-2"
                value={directory}
                onChange={(event) => setDirectory(event.target.value)}
              />
            </label>
          ) : dialog?.kind === 'tasks' ? (
            <div className="grid gap-3 text-xs">
              <label className="grid gap-1">
                {t('documentsBoard')}
                <select
                  className="rounded border bg-background p-2"
                  value={taskBoard}
                  disabled={Boolean(dialog.entry?.business)}
                  onChange={(event) => setTaskBoard(event.target.value)}
                >
                  {project.resources
                    .filter((resource) => resource.type === 'deliverable_board')
                    .map((resource) => (
                      <option value={resource.id} key={resource.id}>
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
                        )[index]?.id === taskBoard,
                    )
                    ?.data?.tasks.filter((task) => task.parentTaskId === null)
                    .map((task) => (
                      <option key={task.id} value={task.id}>
                        {task.title}
                      </option>
                    ))}
                </select>
              </label>
              <p className="text-muted-foreground">{t('documentsTaskHint')}</p>
            </div>
          ) : dialog?.kind === 'import' ? (
            <div className="grid gap-2">
              {boards.flatMap((board) =>
                (board.data?.deliverables ?? []).map((item) => (
                  <Button
                    key={item.id}
                    variant="outline"
                    className="min-w-0 justify-start"
                    disabled={
                      mutation.isPending ||
                      item.confidentiality === 'restricted'
                    }
                    onClick={() =>
                      submit({
                        action: 'import',
                        boardId: project.resources.filter(
                          (resource) => resource.type === 'deliverable_board',
                        )[boards.indexOf(board)]?.id,
                        deliverableId: item.id,
                      })
                    }
                  >
                    <span className="truncate">{item.title}</span>
                  </Button>
                )),
              )}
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
                  <p className="text-xs text-muted-foreground">
                    {t('documentsLabelHint')}
                  </p>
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
          {dialog?.kind !== 'import' && (
            <Button
              disabled={
                mutation.isPending ||
                (dialog?.kind !== 'initialize' && !title.trim())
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
                submit(
                  dialog?.kind === 'tasks'
                    ? {
                        action: 'linkTask',
                        entryId: dialog.entry?.id,
                        boardId: taskBoard,
                        primaryTaskId: taskId || null,
                        expectedBusinessVersion:
                          dialog.entry?.business?.version,
                      }
                    : dialog?.kind === 'initialize'
                      ? { action: 'initialize', directory }
                      : {
                          action:
                            dialog?.kind === 'create' ? 'create' : 'update',
                          entryId: dialog?.entry?.id,
                          title,
                          kind,
                          goal: kind === 'folder' ? '' : goal,
                          ...(dialog?.kind === 'update'
                            ? { labels: splitLabels(labels), fileLabels }
                            : {}),
                        },
                );
              }}
            >
              {t('documentsSave')}
            </Button>
          )}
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
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}
function DocumentEdit({
  project,
  agent,
  copy,
  entry,
  name,
  onSave,
}: {
  project: string;
  agent: string;
  copy: string;
  entry: LibraryEntry;
  name: string;
  onSave: (content: string, hash: string) => Promise<unknown>;
}) {
  const { t } = useTranslation('workspaces');
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [hash, setHash] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  if (!/\.(md|txt|csv|json|html|css|js|ts|xml|yaml|yml)$/i.test(name))
    return null;
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        onClick={async () => {
          setPending(true);
          setError('');
          try {
            const file = await readLibraryFile(
              project,
              agent,
              copy,
              entry.id,
              name,
            );
            const bytes = Uint8Array.from(atob(file.content), (char) =>
              char.charCodeAt(0),
            );
            setText(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
            setHash(file.sha256);
            setOpen(true);
          } catch (error) {
            setError((error as Error).message);
            setOpen(true);
          } finally {
            setPending(false);
          }
        }}
        disabled={pending}
      >
        {t('documentsEdit')}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if (!pending) setOpen(value);
        }}
      >
        <DialogContent className="sm:max-w-2xl">
          <DialogTitle className="break-all">{name}</DialogTitle>
          <DialogDescription>
            {t('documentsDirectDescription')}
          </DialogDescription>
          <textarea
            aria-label={t('documentsContent')}
            className="h-[50dvh] min-w-0 resize-y rounded border bg-background p-2 font-mono text-xs"
            value={text}
            onChange={(event) => setText(event.target.value)}
            disabled={!hash || pending}
          />
          {error && (
            <p role="alert" className="break-words text-xs text-destructive">
              {error}
            </p>
          )}
          <Button
            disabled={!hash || pending}
            onClick={async () => {
              setPending(true);
              try {
                let content = '';
                for (const byte of new TextEncoder().encode(text))
                  content += String.fromCharCode(byte);
                await onSave(btoa(content), hash);
                setOpen(false);
              } catch (error) {
                setError((error as Error).message);
              } finally {
                setPending(false);
              }
            }}
          >
            {t('documentsSave')}
          </Button>
        </DialogContent>
      </Dialog>
    </>
  );
}
