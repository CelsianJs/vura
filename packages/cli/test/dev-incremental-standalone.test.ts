/**
 * What the standalone dev server rebuilds after a save, counted at esbuild.
 *
 * Every esbuild.build() call and every rebuild() of a context is recorded with
 * its entry points, so a test can say how many builds a rescan ran and which
 * modules they bundled.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const { esbuildCalls, contexts } = vi.hoisted(() => ({
  esbuildCalls: [] as any[],
  contexts: [] as Array<{ options: any; rebuilds: number; disposed: boolean }>,
}));
vi.mock('esbuild', async (importOriginal) => {
  const real = await importOriginal<typeof import('esbuild')>();
  return {
    ...real,
    build: (options: any) => {
      esbuildCalls.push(options);
      return real.build(options);
    },
    context: async (options: any) => {
      const ctx = await real.context(options);
      const record = { options, rebuilds: 0, disposed: false };
      contexts.push(record);
      return {
        rebuild: () => {
          record.rebuilds++;
          esbuildCalls.push(options);
          return ctx.rebuild();
        },
        dispose: () => {
          record.disposed = true;
          return ctx.dispose();
        },
      };
    },
  };
});

const { buildManifest } = await import('@celsian/vura-core');
const { startStandaloneServer } = await import('../src/commands/dev.js');

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const fetch: typeof globalThis.fetch = (input, init) =>
  globalThis.fetch(input, { signal: AbortSignal.timeout(5000), ...init });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let root: string;
let srv: Awaited<ReturnType<typeof startStandaloneServer>> | undefined;

afterEach(async () => {
  await srv?.close();
  srv = undefined;
  if (root) await rm(root, { recursive: true, force: true });
});

/**
 * `n` server pages and `n` hybrid pages under one layout, the hybrid pages
 * importing a shared component, and API routes, one of which imports the
 * component's module too.
 */
function appFiles(n: number): Record<string, string> {
  const files: Record<string, string> = {
    'src/pages/_layout.tsx': `export default function Layout({ children }) { return <div class="shell">{children}</div>; }`,
    'src/components/badge.tsx': `export const badgeText = 'badge-v1';\nexport function Badge() { return <b>{badgeText}</b>; }`,
    'src/unused.ts': `export const unused = 1;`,
    'src/api/badge.ts': `import { badgeText } from '../components/badge'; export function GET() { return { badge: badgeText }; }`,
    'src/api/plain.ts': `export function GET() { return { plain: 'plain-v1' }; }`,
  };
  for (let i = 0; i < n; i++) {
    files[`src/pages/server/s${i}.tsx`] = `export const page = { mode: 'server' };\nexport default function Page() { return <main>server-${i}-v1</main>; }`;
    files[`src/pages/hybrid/h${i}.tsx`] = `import { Badge } from '../../components/badge';\nexport const page = { mode: 'hybrid' };\nexport default function Page() { return <main>hybrid-${i} <Badge /></main>; }`;
  }
  return files;
}

async function boot(files: Record<string, string>): Promise<string> {
  root = await mkdtemp(join(tmpdir(), 'vura-dev-incremental-'));
  await mkdir(join(root, 'node_modules'), { recursive: true });
  await symlink(join(repo, 'node_modules', 'what-framework'), join(root, 'node_modules', 'what-framework'));
  for (const [file, content] of Object.entries(files)) await put(file, content);
  srv = await startStandaloneServer(await buildManifest(root), { projectRoot: root, host: '127.0.0.1', port: 0 });
  // Let the start-up catch-up rescan finish; it finds nothing to do.
  await sleep(300);
  return `http://127.0.0.1:${srv.port}`;
}

async function put(file: string, content: string) {
  await mkdir(dirname(join(root, file)), { recursive: true });
  await writeFile(join(root, file), content);
}

async function waitFor(url: string, text: string, attempts = 80): Promise<string> {
  let body = '';
  for (let i = 0; i < attempts; i++) {
    body = await (await fetch(url)).text();
    if (body.includes(text)) return body;
    await sleep(100);
  }
  throw new Error(`${url} never served ${JSON.stringify(text)}; last body: ${body.slice(0, 300)}`);
}

/** The project files each recorded esbuild call bundled, as paths relative to the project. */
function bundledSince(start: number): string[][] {
  return esbuildCalls.slice(start).map((call) => (call.entryPoints ?? []).map((entry: any) => {
    const input = typeof entry === 'string' ? entry : entry.in;
    return input.startsWith('vura-client-entry:') ? input : relative(root, input);
  }));
}

const serverPage = (i: number, text: string) =>
  `export const page = { mode: 'server' };\nexport default function Page() { return <main>${text}</main>; }`;

/** Request every page and browser bundle once, so the current generation holds them all. */
async function loadAll(base: string, n: number) {
  for (let i = 0; i < n; i++) {
    await waitFor(`${base}/server/s${i}`, `server-${i}-v1`);
    await waitFor(`${base}/hybrid/h${i}`, 'badge-v1');
    await waitFor(`${base}/_then/pages/hybrid/h${i}.js`, 'badge-v1');
  }
}

describe('standalone dev rebuild', () => {
  it('rebuilds everything, one esbuild call per bundle kind, when a layout is added', async () => {
    const base = await boot(appFiles(6));
    await loadAll(base, 6);
    const start = esbuildCalls.length;
    // A new layout changes the route table and the browser entry of every
    // page under it, though none of those page files changed.
    await put('src/pages/hybrid/_layout.tsx', `export default function Layout({ children }) { return <section class="hybrid-shell">{children}</section>; }`);
    await waitFor(`${base}/_then/pages/hybrid/h4.js`, 'hybrid-shell');
    const calls = bundledSince(start);
    // Server modules with JSX, server modules without, browser bundles.
    expect(calls.length).toBeLessThanOrEqual(3);
    expect(calls.flat()).toContain('src/pages/hybrid/_layout.tsx');
    expect(calls.flat().filter((entry) => entry.startsWith('vura-client-entry:'))).toHaveLength(6);
    expect(await (await fetch(`${base}/hybrid/h3`)).text()).toContain('hybrid-shell');
  });

  it('rebuilds only the saved page\'s own bundles', async () => {
    const base = await boot(appFiles(4));
    await loadAll(base, 4);
    let start = esbuildCalls.length;
    await put('src/pages/server/s2.tsx', serverPage(2, 'server-2-v2'));
    await waitFor(`${base}/server/s2`, 'server-2-v2');
    expect(bundledSince(start).flat()).toEqual(['src/pages/server/s2.tsx']);

    start = esbuildCalls.length;
    await put('src/pages/hybrid/h1.tsx', `import { Badge } from '../../components/badge';\nexport const page = { mode: 'hybrid' };\nexport default function Page() { return <main>hybrid-1-v2 <Badge /></main>; }`);
    await waitFor(`${base}/_then/pages/hybrid/h1.js`, 'hybrid-1-v2');
    expect(bundledSince(start).flat().sort()).toEqual(['src/pages/hybrid/h1.tsx', 'vura-client-entry:0']);
    expect(await (await fetch(`${base}/hybrid/h1`)).text()).toContain('hybrid-1-v2');
    // Unchanged pages are still served from the bundles they had.
    expect(await (await fetch(`${base}/server/s2`)).text()).toContain('server-2-v2');
    expect(await (await fetch(`${base}/hybrid/h0`)).text()).toContain('hybrid-0');
  });

  it('rebuilds every page and API bundle that imports a saved shared module, and serves the new code', async () => {
    const base = await boot(appFiles(3));
    await loadAll(base, 3);
    const start = esbuildCalls.length;
    await put('src/components/badge.tsx', `export const badgeText = 'badge-v2';\nexport function Badge() { return <b>{badgeText}</b>; }`);
    await waitFor(`${base}/api/badge`, 'badge-v2');
    const bundled = bundledSince(start).flat();
    expect(bundled.filter((entry) => !entry.startsWith('vura-client-entry:')).sort()).toEqual([
      'src/api/badge.ts', 'src/pages/hybrid/h0.tsx', 'src/pages/hybrid/h1.tsx', 'src/pages/hybrid/h2.tsx',
    ]);
    expect(bundled.filter((entry) => entry.startsWith('vura-client-entry:'))).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      expect(await (await fetch(`${base}/hybrid/h${i}`)).text()).toContain('badge-v2');
      expect(await (await fetch(`${base}/_then/pages/hybrid/h${i}.js`)).text()).toContain('badge-v2');
    }
  });

  it('serves an added page, stops serving a deleted one and keeps serving the rest', async () => {
    const base = await boot(appFiles(2));
    await loadAll(base, 2);
    await put('src/pages/server/added.tsx', serverPage(99, 'added-page'));
    await waitFor(`${base}/server/added`, 'added-page');
    await rm(join(root, 'src/pages/server/s1.tsx'));
    for (let i = 0; i < 80 && (await fetch(`${base}/server/s1`)).status !== 404; i++) await sleep(100);
    expect((await fetch(`${base}/server/s1`)).status).toBe(404);
    expect(await (await fetch(`${base}/server/s0`)).text()).toContain('server-0-v1');
  });

  it('keeps serving the previous generation through a syntax error and recovers when it is fixed', async () => {
    const errors = vi.spyOn(console, 'error');
    try {
      const base = await boot(appFiles(2));
      await loadAll(base, 2);
      const before = await (await fetch(`${base}/server/s0`)).text();
      await put('src/pages/server/s0.tsx', `export const page = { mode: 'server' };\nexport default function Page( { return <main>broken</main>; }`);
      for (let i = 0; i < 80 && !errors.mock.calls.some((args) => String(args[0]).includes('route re-scan failed')); i++) await sleep(100);
      expect(errors.mock.calls.some((args) => String(args[0]).includes('route re-scan failed'))).toBe(true);
      // Same page, same generation: the reload client in it still names the old one.
      expect(await (await fetch(`${base}/server/s0`)).text()).toBe(before);
      await put('src/pages/server/s0.tsx', serverPage(0, 'server-0-fixed'));
      await waitFor(`${base}/server/s0`, 'server-0-fixed');
    } finally {
      errors.mockRestore();
    }
  });

  it('serves an API edit on the next request after rebuilding only that route', async () => {
    const base = await boot(appFiles(2));
    expect(await (await fetch(`${base}/api/plain`)).text()).toContain('plain-v1');
    const start = esbuildCalls.length;
    await put('src/api/plain.ts', `export function GET() { return { plain: 'plain-v2' }; }`);
    await waitFor(`${base}/api/plain`, 'plain-v2');
    expect(bundledSince(start).flat()).toEqual(['src/api/plain.ts']);
  });

  it('rebuilds a browser bundle when an action it imports changes', async () => {
    const files = appFiles(1);
    files['src/actions/greet.ts'] = `export async function hello() { return 'hi'; }`;
    files['src/pages/hybrid/h0.tsx'] = `import { hello } from '../../actions/greet';\nexport const page = { mode: 'hybrid' };\nexport default function Page() { return <main onClick={() => hello()}>hybrid-0</main>; }`;
    const base = await boot(files);
    await waitFor(`${base}/hybrid/h0`, 'hybrid-0');
    await waitFor(`${base}/_then/pages/hybrid/h0.js`, 'hybrid-0');
    const start = esbuildCalls.length;
    // Same exports, so the same routes: this is the incremental path. (A
    // changed export list changes the manifest and rebuilds everything.)
    await put('src/actions/greet.ts', `export async function hello() { return 'hello-v2'; }`);
    for (let i = 0; i < 80 && !bundledSince(start).flat().includes('vura-client-entry:0'); i++) await sleep(100);
    // The server bundles inline the action; the browser bundle's stub is generated from it.
    expect(bundledSince(start).flat().sort()).toEqual(['src/actions/greet.ts', 'src/pages/hybrid/h0.tsx', 'vura-client-entry:0']);
  });

  it('reuses one esbuild context per entry set across saves and disposes them on close', async () => {
    const base = await boot(appFiles(2));
    await loadAll(base, 2);
    const first = contexts.length;
    for (const version of ['v2', 'v3', 'v4']) {
      await put('src/pages/hybrid/h0.tsx', `export const page = { mode: 'hybrid' };\nexport default function Page() { return <main>hybrid-0-${version}</main>; }`);
      await waitFor(`${base}/_then/pages/hybrid/h0.js`, `hybrid-0-${version}`);
      expect(await (await fetch(`${base}/hybrid/h0`)).text()).toContain(`hybrid-0-${version}`);
    }
    // One context for the page's server bundle, one for its browser bundle.
    const created = contexts.slice(first);
    expect(created).toHaveLength(2);
    expect(created.map((ctx) => ctx.rebuilds)).toEqual([3, 3]);
    expect(created.some((ctx) => ctx.disposed)).toBe(false);
    await srv!.close();
    srv = undefined;
    expect(created.every((ctx) => ctx.disposed)).toBe(true);
  });

  it('does nothing for a save to a file no loaded bundle imports', async () => {
    const logs = vi.spyOn(console, 'log');
    try {
      const base = await boot(appFiles(2));
      await loadAll(base, 2);
      const start = esbuildCalls.length;
      const updates = () => logs.mock.calls.filter((args) => String(args[0]).includes('source updated')).length;
      const updatesBefore = updates();
      await put('src/unused.ts', `export const unused = 2;`);
      await sleep(500);
      expect(bundledSince(start)).toEqual([]);
      expect(updates()).toBe(updatesBefore);
      await put('src/pages/server/s0.tsx', serverPage(0, 'server-0-v2'));
      await waitFor(`${base}/server/s0`, 'server-0-v2');
      expect(bundledSince(start).flat()).toEqual(['src/pages/server/s0.tsx']);
      expect(updates()).toBe(updatesBefore + 1);
    } finally {
      logs.mockRestore();
    }
  });
});
