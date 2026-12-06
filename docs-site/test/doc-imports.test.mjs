// Every name a docs sample or package README imports from a Vura package must
// be a real export of that package entry, so a reader who copies a sample
// never meets "has no exported member". Exports are read from each package's
// TypeScript source with the compiler's own module resolution, so types and
// re-exports (`export * from`) count the same as values.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const IMPORT = /import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"]((?:@celsian\/vura-[a-z-]+|create-vura))(\/[a-z-]+)?['"]/g;

function docFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return docFiles(path);
    return /\.(md|html)$/.test(name) ? [path] : [];
  });
}

function packages() {
  const byName = new Map();
  for (const dir of readdirSync(join(ROOT, 'packages'))) {
    const manifest = join(ROOT, 'packages', dir, 'package.json');
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    byName.set(pkg.name, { dir: join(ROOT, 'packages', dir), pkg });
  }
  return byName;
}

/** The TypeScript source behind a package export path such as `.` or `./config`. */
function entrySource({ dir, pkg }, subpath) {
  const target = pkg.exports?.[subpath];
  if (!target) return null;
  const built = typeof target === 'string' ? target : (target.types ?? target.import ?? target.default);
  return resolve(dir, built.replace(/^\.\/dist\//, './src/').replace(/\.d\.ts$|\.js$/, '.ts'));
}

function exportNames(source) {
  const program = ts.createProgram([source], {
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
    skipLibCheck: true,
    noEmit: true,
  });
  const checker = program.getTypeChecker();
  const moduleSymbol = checker.getSymbolAtLocation(program.getSourceFile(source));
  return new Set(checker.getExportsOfModule(moduleSymbol).map((symbol) => symbol.name));
}

/** Each `{ name }` imported from a Vura package, keyed by import specifier. */
function importsByPackage(files) {
  const found = new Map();
  for (const file of files) {
    for (const match of readFileSync(file, 'utf8').matchAll(IMPORT)) {
      const specifier = match[2] + (match[3] ?? '');
      for (const part of match[1].split(',')) {
        const name = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim();
        if (!name) continue;
        if (!found.has(specifier)) found.set(specifier, []);
        found.get(specifier).push({ name, file: relative(ROOT, file) });
      }
    }
  }
  return found;
}

describe('imports in docs samples', () => {
  const files = [
    ...docFiles(join(ROOT, 'docs-site/pages')),
    join(ROOT, 'README.md'),
    ...readdirSync(join(ROOT, 'packages')).map((dir) => join(ROOT, 'packages', dir, 'README.md')),
  ].filter((file) => existsSync(file));
  const imports = importsByPackage(files);
  const byName = packages();

  it('finds samples to check', () => {
    expect(imports.get('@celsian/vura-core')?.length ?? 0).toBeGreaterThan(20);
  });

  it('names only real exports of published packages', () => {
    const problems = [];
    for (const [specifier, list] of imports) {
      const [, name, subpath] = /^(@celsian\/vura-[a-z-]+|create-vura)(\/.*)?$/.exec(specifier);
      const entry = byName.get(name);
      // The native compiler is an unpublished prototype with no entry to import.
      if (entry?.pkg.private) continue;
      const source = entry && entrySource(entry, `.${subpath ?? ''}`);
      if (!source) {
        problems.push(`${specifier}: no such package entry (${list[0].file})`);
        continue;
      }
      const names = exportNames(source);
      for (const { name: imported, file } of list) {
        if (!names.has(imported)) problems.push(`${file}: ${specifier} has no export ${imported}`);
      }
    }
    expect(problems).toEqual([]);
  });
});
