// The CLI's command is `vura` and its package is `@celsian/vura-cli`. npx takes
// the name of a package when the project has no such command installed, so the
// docs have to name the package, or a reader runs whatever has that name on npm.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const BY_COMMAND = /\bnpx (?:-\S+ )*vura(?![\w-])|"npx", "args": \["vura"/g;

function markdownFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return markdownFiles(path);
    return name.endsWith('.md') ? [path] : [];
  });
}

describe('npx in the docs', () => {
  it('names the package of the CLI and not its command', () => {
    const files = [
      ...markdownFiles(join(ROOT, 'docs-site/pages')),
      ...markdownFiles(join(ROOT, 'docs-site/versions')),
      join(ROOT, 'README.md'),
      ...readdirSync(join(ROOT, 'packages')).map((dir) => join(ROOT, 'packages', dir, 'README.md')),
    ].filter((file) => existsSync(file));
    const wrong = files.flatMap((file) => [...readFileSync(file, 'utf8').matchAll(BY_COMMAND)].map(([text]) => `${relative(ROOT, file)}: ${text}`));
    expect(wrong).toEqual([]);
  });
});
