// A scaffolded app compiles with Node16 module resolution, where a relative
// import needs its file extension (`'../actions/todos.js'`). A docs sample
// that leaves it off is a type error the moment a reader pastes it, so every
// relative import in a TypeScript sample must name its extension.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CODE_BLOCK = /```(ts|tsx|typescript)\n([\s\S]*?)```/g;
const RELATIVE_IMPORT = /\bfrom\s+['"](\.{1,2}\/[^'"]+)['"]/g;
const HAS_EXTENSION = /\.(js|jsx|mjs|cjs|json|css)$/;

function markdownFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return markdownFiles(path);
    return name.endsWith('.md') ? [path] : [];
  });
}

/** Every extensionless relative import in a TypeScript sample, as `file: specifier`. */
export function extensionlessImports(files) {
  const found = [];
  for (const file of files) {
    for (const [, , code] of readFileSync(file, 'utf8').matchAll(CODE_BLOCK)) {
      for (const [, specifier] of code.matchAll(RELATIVE_IMPORT)) {
        if (!HAS_EXTENSION.test(specifier)) found.push(`${relative(ROOT, file)}: ${specifier}`);
      }
    }
  }
  return found;
}

describe('relative imports in docs samples', () => {
  const files = [
    ...markdownFiles(join(ROOT, 'docs-site/pages')),
    join(ROOT, 'README.md'),
    ...readdirSync(join(ROOT, 'packages')).map((dir) => join(ROOT, 'packages', dir, 'README.md')),
  ].filter((file) => existsSync(file));

  it('finds relative imports in TypeScript samples to check', () => {
    const count = files.reduce((total, file) => total + [...readFileSync(file, 'utf8').matchAll(CODE_BLOCK)]
      .reduce((n, [, , code]) => n + [...code.matchAll(RELATIVE_IMPORT)].length, 0), 0);
    expect(count).toBeGreaterThan(5);
  });

  it('name the file extension, as Node16 resolution requires', () => {
    expect(extensionlessImports(files)).toEqual([]);
  });
});
