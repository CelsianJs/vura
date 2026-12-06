/**
 * What the standalone dev server rebuilds after a save, counted at esbuild.
 *
 * Every esbuild.build() call is recorded with its entry points, so a test can
 * say how many calls a rescan made and which modules they bundled.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const { esbuildCalls } = vi.hoisted(() => ({ esbuildCalls: [] as any[] }));
vi.mock('esbuild', async (importOriginal) => {
  const real = await importOriginal<typeof import('esbuild')>();
  return {
    ...real,
    build: (options: any) => {
      esbuildCalls.push(options);
      return real.build(options);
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

describe('standalone dev rebuild', () => {
  it('bundles every module of a kind in one esbuild call, however many pages the app has', async () => {
    const base = await boot(appFiles(6));
    await waitFor(`${base}/server/s0`, 'server-0-v1');
    const start = esbuildCalls.length;
    await put('src/pages/server/s0.tsx', `export const page = { mode: 'server' };\nexport default function Page() { return <main>server-0-v2</main>; }`);
    await waitFor(`${base}/server/s0`, 'server-0-v2');
    const calls = bundledSince(start);
    // Server modules with JSX, server modules without, browser bundles.
    expect(calls.length).toBeLessThanOrEqual(3);
    expect(calls.flat()).toContain('src/pages/server/s0.tsx');
  });
});
