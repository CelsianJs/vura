import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { buildCommand } from '../src/commands/build.js';

const WHAT_FRAMEWORK = fileURLToPath(new URL('../node_modules/what-framework', import.meta.url));

const tempRoots = new Set<string>();

afterEach(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
    tempRoots.delete(root);
  }
});

const counter = (name: string, imports = '', use = '') => `
import { useSignal } from 'what-framework';
${imports}
export const page = { mode: 'client', title: '${name}' };
export default function Page() {
  const count = useSignal(0);
  return <main><h1>${name}</h1>${use}<button onClick={() => count(count() + 1)}>{() => count()}</button></main>;
}
`;

// Three client pages and a hybrid one share What Framework. `a` and `b` also
// share mid.ts, which imports deep.ts; `deep/c` imports deep.ts directly and
// `h` neither. So What, mid.ts and deep.ts land in three chunks, and each page
// needs a different set of them.
const FILES: Record<string, string> = {
  'src/lib/deep.ts': `export const deep = (n: number) => 'deep-value-' + n;\n`,
  'src/lib/mid.ts': `import { deep } from './deep';\nexport const mid = (n: number) => 'mid:' + deep(n);\n`,
  'src/pages/a.tsx': counter('Page A', "import { mid } from '../lib/mid';", '<p>{mid(1)}</p>'),
  'src/pages/b.tsx': counter('Page B', "import { mid } from '../lib/mid';", '<p>{mid(2)}</p>'),
  'src/pages/deep/c.tsx': counter('Page C', "import { deep } from '../../lib/deep';", '<p>{deep(3)}</p>'),
  'src/pages/h.tsx': `
import { useSignal } from 'what-framework';
export const page = { mode: 'hybrid', title: 'Hybrid' };
export default function Hybrid() {
  const on = useSignal(false);
  return <main><button onClick={() => on(!on())}>{() => (on() ? 'on' : 'off')}</button></main>;
}
`,
  'src/pages/index.tsx': `
export const page = { mode: 'static', title: 'Home' };
export default function Home() { return <h1>Home</h1>; }
`,
};

const BROWSER_PAGES = ['a', 'b', 'deep/c', 'h'];
const SPLIT = 'export default { build: { splitting: true } };\n';

async function buildApp(config?: string, root = mkdtempSync(join(tmpdir(), 'vura-cli-build-splitting-'))): Promise<string> {
  if (!tempRoots.has(root)) {
    tempRoots.add(root);
    mkdirSync(join(root, 'node_modules'));
    symlinkSync(WHAT_FRAMEWORK, join(root, 'node_modules/what-framework'), 'junction');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');
    for (const [file, content] of Object.entries(FILES)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), content);
    }
  }
  if (config) writeFileSync(join(root, 'vura.config.js'), config);

  const cwd = process.cwd();
  process.chdir(root);
  const log = console.log;
  console.log = () => {};
  try {
    await buildCommand([]);
  } finally {
    console.log = log;
    process.chdir(cwd);
  }
  return root;
}

const html = (root: string, page: string) => readFileSync(join(root, 'dist', 'static', page, 'index.html'), 'utf8');
const scriptsOf = (markup: string) => [...markup.matchAll(/<script type="module" src="([^"]+)"/g)].map((m) => m[1]!);
const preloadsOf = (markup: string) => [...markup.matchAll(/<link rel="modulepreload" href="([^"]+)">/g)].map((m) => m[1]!);

/** Relative modules a built file imports, as URLs. */
function importsOf(root: string, url: string): string[] {
  const source = readFileSync(join(root, 'dist', 'static', url), 'utf8');
  return [...source.matchAll(/(?:^|[;}\s])(?:import|export)\s*(?:[\w$*{},\s]*?from\s*)?["'](\.{1,2}\/[^"']+)["']/g)]
    .map((m) => new URL(m[1]!, `http://x${url}`).pathname);
}

/** Every module `url` loads before it runs, following imports through chunks. */
function graphOf(root: string, url: string): Set<string> {
  const seen = new Set<string>();
  const queue = importsOf(root, url);
  while (queue.length > 0) {
    const next = queue.shift()!;
    if (seen.has(next)) continue;
    seen.add(next);
    queue.push(...importsOf(root, next));
  }
  return seen;
}

function clientFiles(root: string): string[] {
  const base = join(root, 'dist', 'static', '_then', 'pages');
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
  return walk(base).filter((f) => f.endsWith('.js'));
}

/**
 * String literals that occur in exactly one file of What's production build.
 * Each one stands for the module it comes from: wherever esbuild puts that
 * module, the literal goes too.
 */
function whatModuleMarkers(): string[] {
  const packages = ['what-framework', 'what-core'].map((name) =>
    name === 'what-framework' ? realpathSync(WHAT_FRAMEWORK) : join(realpathSync(WHAT_FRAMEWORK), '..', name),
  );
  const filesByLiteral = new Map<string, Set<string>>();
  for (const pkg of packages) {
    const dist = join(pkg, 'dist');
    for (const file of readdirSync(dist).filter((f) => f.endsWith('.min.js'))) {
      for (const m of readFileSync(join(dist, file), 'utf8').matchAll(/"([^"\\\n]{12,80})"/g)) {
        const files = filesByLiteral.get(m[1]!) ?? new Set<string>();
        files.add(join(dist, file));
        filesByLiteral.set(m[1]!, files);
      }
    }
  }
  return [...filesByLiteral].filter(([, files]) => files.size === 1).map(([literal]) => literal);
}

describe('vura build and build.splitting', () => {
  it('puts each What Framework module in exactly one output file', async () => {
    const root = await buildApp(SPLIT);
    const outputs = clientFiles(root).map((file) => readFileSync(file, 'utf8'));

    const found = whatModuleMarkers()
      .map((literal) => ({ literal, files: outputs.filter((text) => text.includes(literal)).length }))
      .filter(({ files }) => files > 0);
    // What's runtime is in the build at all, so the check below has something to check.
    expect(found.length).toBeGreaterThan(20);
    expect(found.filter(({ files }) => files > 1)).toEqual([]);
    // And it is not in the entries: they hold the page and its boot code.
    expect(clientFiles(root).filter((file) => !file.includes('/_chunks/')).length).toBe(BROWSER_PAGES.length);
  }, 60_000);

  it('preloads exactly the chunks each entry loads', async () => {
    const root = await buildApp(SPLIT);
    const preloadSets = new Set<string>();
    for (const page of BROWSER_PAGES) {
      const markup = html(root, page);
      const [entry, ...others] = scriptsOf(markup);
      expect(others).toEqual([]);
      expect(entry).toMatch(new RegExp(`^/_then/pages/${page}\\.[A-Z2-7]{8}\\.js$`));

      const loaded = graphOf(root, entry!);
      const preloads = preloadsOf(markup);
      expect(new Set(preloads).size).toBe(preloads.length);
      expect([...preloads].sort(), page).toEqual([...loaded].sort());
      for (const url of preloads) {
        expect(url).toMatch(/^\/_then\/pages\/_chunks\/chunk\.[A-Z2-7]{8}\.js$/);
        expect(existsSync(join(root, 'dist', 'static', url))).toBe(true);
      }
      preloadSets.add([...preloads].sort().join(' '));
    }
    // a and b share a set; deep/c and h each have their own.
    expect(preloadSets.size).toBe(3);

    // A static page loads no JavaScript and preloads none.
    expect(scriptsOf(html(root, ''))).toEqual([]);
    expect(preloadsOf(html(root, ''))).toEqual([]);
  }, 60_000);

  it('compresses chunks for the Node server and prunes chunks from earlier builds', async () => {
    const root = await buildApp(SPLIT);
    const chunksDir = join(root, 'dist', 'static', '_then', 'pages', '_chunks');
    const stale = join(chunksDir, 'chunk.STALE234.js');
    writeFileSync(stale, 'export const stale = 1;\n');
    writeFileSync(stale + '.br', '');

    await buildApp(undefined, root);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(stale + '.br')).toBe(false);
    const big = readdirSync(chunksDir).filter((f) => f.endsWith('.js') && readFileSync(join(chunksDir, f)).length >= 1024);
    expect(big.length).toBeGreaterThan(0);
    for (const chunk of big) {
      const bytes = readFileSync(join(chunksDir, chunk));
      expect(brotliDecompressSync(readFileSync(join(chunksDir, chunk + '.br'))).equals(bytes), chunk).toBe(true);
      expect(gunzipSync(readFileSync(join(chunksDir, chunk + '.gz'))).equals(bytes), chunk).toBe(true);
    }
  }, 60_000);

  it('gives each page one self-contained bundle by default', async () => {
    // Splitting is opt-in: over HTTP/1.1 a cold page paid one request per
    // chunk (26 instead of 1 on a hybrid page of the benchmark app).
    const root = await buildApp();
    expect(existsSync(join(root, 'dist', 'static', '_then', 'pages', '_chunks'))).toBe(false);
    for (const page of BROWSER_PAGES) {
      const markup = html(root, page);
      expect(markup, page).not.toContain('modulepreload');
      const [entry] = scriptsOf(markup);
      expect(entry).toMatch(new RegExp(`^/_then/pages/${page}\\.[a-f0-9]{12}\\.js$`));
      expect(importsOf(root, entry!)).toEqual([]);
    }
  }, 60_000);

  it('gives each page one self-contained bundle with build.splitting: false', async () => {
    const root = await buildApp('export default { build: { splitting: false } };\n');
    expect(existsSync(join(root, 'dist', 'static', '_then', 'pages', '_chunks'))).toBe(false);
    for (const page of BROWSER_PAGES) {
      const markup = html(root, page);
      const [entry] = scriptsOf(markup);
      expect(entry).toMatch(new RegExp(`^/_then/pages/${page}\\.[a-f0-9]{12}\\.js$`));
      expect(importsOf(root, entry!)).toEqual([]);
      expect(preloadsOf(markup)).toEqual([]);
    }
  }, 60_000);
});
