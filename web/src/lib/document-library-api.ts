import type { DocumentLibraryWriteData } from '@/generated/document-library.types';
import { projectsApi } from './projects-api';
export type LibraryCommand = Omit<
  DocumentLibraryWriteData['body'],
  'agentThreadId' | 'copyId' | 'revision'
>;
export interface LibraryFile {
  name: string;
  labels: string[];
  sha256: string | null;
  size: number;
  path: string;
  currentVersionNumber?: number;
  versions?: {
    id?: string;
    number: number;
    sha256: string;
    size?: number;
    createdAt: number;
    author: string;
    comment: string;
  }[];
}
export interface LibraryEntry {
  id: string;
  title: string;
  kind: 'folder' | 'deliverable';
  goal: string;
  labels: string[];
  files: LibraryFile[];
  hash: string;
  validation: 'not_required' | 'pending' | 'approved' | 'outdated';
  nestedDirectories: string[];
  storage: 'local' | 'git';
  available: boolean;
  writable: boolean;
  origin?: 'local' | 'git' | 'deliverable' | 'folder';
  readIssue?:
    | 'tooManyFiles'
    | 'tooDeep'
    | 'unsafePath'
    | 'fileLimit'
    | 'unavailable';
  business?: {
    boardId: string;
    id: string;
    version: number;
    primaryTaskId: string | null;
    taskIds: string[];
  } | null;
}
export interface LibraryState {
  revision: string | null;
  directory: string;
  copyId: string | null;
  writable: boolean;
  gitAvailable: boolean;
  copies: { id: string; name: string; writable: boolean }[];
  entries: LibraryEntry[];
}
export const libraryUrl = (project: string) =>
  `/${encodeURIComponent(project)}/documents`;
export const libraryScope = (agent: string, copy: string) =>
  new URLSearchParams({
    agentThreadId: agent,
    ...(copy ? { copyId: copy } : {}),
  }).toString();
export const readLibrary = (project: string, agent: string, copy: string) =>
  projectsApi<LibraryState>(
    `${libraryUrl(project)}?${libraryScope(agent, copy)}`,
  );
export const writeLibrary = (
  project: string,
  agent: string,
  copy: string,
  revision: string | null,
  command: LibraryCommand,
) =>
  projectsApi<LibraryState>(libraryUrl(project), {
    method: 'POST',
    body: JSON.stringify({
      agentThreadId: agent,
      copyId: copy || null,
      revision,
      ...command,
    }),
  });
export const readLibraryFile = (
  project: string,
  agent: string,
  copy: string,
  entry: string,
  name: string,
) =>
  projectsApi<{ name: string; content: string; sha256: string }>(
    `${libraryUrl(project)}/${encodeURIComponent(entry)}/files/${encodeURIComponent(name)}?${libraryScope(agent, copy)}`,
  );

export const libraryHistory = (
  project: string,
  agent: string,
  copy: string,
  entry: string,
  name: string,
  hash?: string,
) =>
  projectsApi<string[] | { name: string; content: string; sha256: string }>(
    `${libraryUrl(project)}/${encodeURIComponent(entry)}/history/${encodeURIComponent(name)}?${libraryScope(agent, copy)}${hash ? `&hash=${encodeURIComponent(hash)}` : ''}`,
  );
