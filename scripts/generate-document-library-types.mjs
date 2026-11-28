/** Generate the new document-library contract without rewriting older API clients. */
import { readFile, writeFile, mkdtemp, copyFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temporary = await mkdtemp(join(tmpdir(), 'mergeron-document-contract-'));
try {
  const source = process.argv[2] ?? 'http://127.0.0.1:8172/api/docs-json';
  const document = JSON.parse(
    source.startsWith('http')
      ? await (await fetch(source)).text()
      : await readFile(source, 'utf8'),
  );
  const paths = Object.fromEntries(
    Object.entries(document.paths).filter(([path]) =>
      path.startsWith('/api/projects/{projectId}/documents'),
    ),
  );
  if (Object.keys(paths).length !== 3)
    throw new Error('Document library routes are missing from OpenAPI');
  const input = join(temporary, 'openapi.json');
  await writeFile(
    input,
    JSON.stringify({ ...document, paths, components: {} }),
  );
  execFileSync(
    join(root, 'web/node_modules/.bin/openapi-ts'),
    ['-i', input, '-o', join(temporary, 'output'), '-p', '@hey-api/typescript'],
    {
      cwd: join(root, 'web'),
      env: {
        ...process.env,
        PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`,
      },
      stdio: 'inherit',
    },
  );
  await copyFile(
    join(temporary, 'output/types.gen.ts'),
    join(root, 'web/src/generated/document-library.types.ts'),
  );
} finally {
  await rm(temporary, { recursive: true, force: true });
}
