import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { readdir, lstat } from 'node:fs/promises';
import { z } from 'zod';
import {
  digest,
  gitChild,
  readGitFile,
  relativeGitDirectory,
  writeGitFile,
} from './git-deliverables-format';

export const libraryIndex = '.mergeron-documents.json';
const label = z.string().trim().min(1).max(80);
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/);
export const libraryFileName = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (value) =>
      !value.startsWith('.') &&
      !/[\\/]/.test(value) &&
      !Array.from(value).some(
        (character) =>
          character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      ) &&
      Buffer.byteLength(value) <= 255,
  );
export const libraryEntry = z
  .object({
    id: identifier,
    title: z.string().trim().min(1).max(160),
    kind: z.enum(['folder', 'deliverable']),
    goal: z.string().max(20000).default(''),
    labels: z.array(label).max(50).default([]),
    files: z
      .array(
        z
          .object({ name: libraryFileName, labels: z.array(label).max(10) })
          .strict(),
      )
      .max(500),
    approvedHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable()
      .default(null),
  })
  .strict();
export const librarySchema = z
  .object({
    format: z.literal('mergeron-documents'),
    version: z.literal(1),
    directory: z.string().transform(relativeGitDirectory),
    entries: z.array(libraryEntry).max(100),
  })
  .strict()
  .superRefine((library, ctx) => {
    const unique = (values: string[]) =>
      new Set(values.map((s) => s.toLocaleLowerCase())).size === values.length;
    if (
      !unique(library.entries.map((entry) => entry.id)) ||
      library.entries.reduce((count, entry) => count + entry.files.length, 0) >
        1000 ||
      library.entries.some(
        (entry) =>
          !unique(entry.labels) ||
          !unique(entry.files.map((file) => file.name)) ||
          entry.files.some(
            (file) =>
              !unique(file.labels) ||
              file.labels.some((label) => !entry.labels.includes(label)),
          ),
      )
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Duplicate entries, filenames or unknown labels',
      });
  });
export type DocumentLibrary = z.infer<typeof librarySchema>;
export type DocumentEntry = z.infer<typeof libraryEntry>;
export type LibraryState = {
  library: DocumentLibrary;
  revision: string | null;
};

/** One portable manifest; file contents always come from the selected checkout. */
export class DocumentLibraryStore {
  private readonly hashes = new Map<
    string,
    { stamp: string; sha256: string; size: number }
  >();
  constructor(readonly root: string) {}
  async read(): Promise<LibraryState> {
    const bytes = await readGitFile(this.root, libraryIndex, 2 * 1024 * 1024);
    if (!bytes)
      return {
        library: {
          format: 'mergeron-documents',
          version: 1,
          directory: 'documents-projet',
          entries: [],
        },
        revision: null,
      };
    try {
      return {
        library: librarySchema.parse(JSON.parse(bytes.toString('utf8'))),
        revision: digest(bytes),
      };
    } catch {
      throw new BadRequestException('DOCUMENT_LIBRARY_INVALID_MANIFEST');
    }
  }
  async save(library: DocumentLibrary, revision: string | null) {
    const checked = librarySchema.parse(library);
    const bytes = Buffer.from(JSON.stringify(checked, null, 2) + '\n');
    await writeGitFile(this.root, libraryIndex, bytes, revision);
    return digest(bytes);
  }
  filePath(library: DocumentLibrary, entryId: string, name: string) {
    if (!library.entries.some((entry) => entry.id === entryId))
      throw new NotFoundException('DOCUMENT_ENTRY_NOT_FOUND');
    return `${library.directory}/${entryId}/${libraryFileName.parse(name)}`;
  }
  async inspect(library: DocumentLibrary, entry: DocumentEntry) {
    const directory = `${library.directory}/${entry.id}`;
    const target = await gitChild(this.root, directory);
    const children = await readdir(target, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [] as Dirent[];
        throw error;
      },
    );
    if (children.some((child) => child.isSymbolicLink()))
      throw new BadRequestException('DOCUMENT_LIBRARY_UNSAFE_LINK');
    // Unregistered files created by an agent are visible immediately. Nested directories
    // are reported rather than silently flattened or discarded.
    const names = [
      ...new Set([
        ...entry.files.map((file) => file.name),
        ...children
          .filter(
            (child) =>
              child.isFile() && libraryFileName.safeParse(child.name).success,
          )
          .map((child) => child.name),
      ]),
    ].sort();
    if (names.length > 500)
      throw new BadRequestException('DOCUMENT_LIBRARY_TOO_MANY_FILES');
    const files: {
      name: string;
      labels: string[];
      sha256: string | null;
      size: number;
      path: string;
    }[] = [];
    for (const name of names) {
      const relative = this.filePath(library, entry.id, name);
      const location = await gitChild(this.root, relative);
      const stat = await lstat(location).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null;
          throw error;
        },
      );
      const stamp = stat
        ? JSON.stringify([
            stat.dev,
            stat.ino,
            stat.size,
            stat.mtimeMs,
            stat.ctimeMs,
          ])
        : '';
      let cached = this.hashes.get(relative);
      if (!cached || cached.stamp !== stamp) {
        const bytes = await readGitFile(this.root, relative);
        cached = bytes
          ? { stamp, sha256: digest(bytes), size: bytes.length }
          : undefined;
        if (cached) {
          if (this.hashes.size >= 1000) this.hashes.clear();
          this.hashes.set(relative, cached);
        } else this.hashes.delete(relative);
      }
      files.push({
        name,
        labels: entry.files.find((file) => file.name === name)?.labels ?? [],
        sha256: cached?.sha256 ?? null,
        size: cached?.size ?? 0,
        path: location,
      });
    }
    const hash = digest(
      JSON.stringify([
        entry.title,
        entry.kind,
        entry.goal,
        entry.labels,
        files.map(({ name, sha256, labels }) => [name, sha256, labels]),
      ]),
    );
    return {
      ...entry,
      files,
      hash,
      validation:
        entry.kind === 'folder'
          ? 'not_required'
          : !entry.approvedHash
            ? 'pending'
            : entry.approvedHash === hash && files.every((file) => file.sha256)
              ? 'approved'
              : 'outdated',
      nestedDirectories: children
        .filter((child) => child.isDirectory())
        .map((child) => child.name),
    };
  }
  async write(
    library: DocumentLibrary,
    entryId: string,
    name: string,
    bytes: Buffer,
    expectedHash: string | null,
  ) {
    const relative = this.filePath(library, entryId, name);
    await writeGitFile(this.root, relative, bytes, expectedHash);
    this.hashes.delete(relative);
    return digest(bytes);
  }
  add(
    library: DocumentLibrary,
    input: Pick<DocumentEntry, 'title' | 'kind' | 'goal'>,
  ) {
    const entry = libraryEntry.parse({ ...input, id: randomUUID(), files: [] });
    library.entries.push(entry);
    return entry;
  }
  assertRevision(actual: string | null, expected: string | null) {
    if (actual !== expected)
      throw new ConflictException('DOCUMENT_LIBRARY_CHANGED');
  }
}
