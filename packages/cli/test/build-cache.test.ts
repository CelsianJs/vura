import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { brotliDecompressSync } from 'node:zlib';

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

const { buildCommand } = await import('../src/commands/build.js');

const tempRoots = new Set<string>();

afterEach(() => {
  delete process.env.VURA_NO_CACHE;
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
    tempRoots.delete(root);
  }
});

function createFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'vura-cli-build-cache-'));
  tempRoots.add(root);
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(fileURLToPath(new URL('../node_modules/what-framework', import.meta.url)), join(root, 'node_modules/what-framework'), 'junction');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');
  const write = (rel: string, contents: string) => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), contents);
  };
  write('src/components/Banner.tsx', `export function Banner() { return <header>banner-v1</header>; }\n`);
  write('src/pages/index.tsx', `
    import { Banner } from '../components/Banner.tsx';
    export const page = { mode: 'hybrid', title: 'Home' };
    export default function Home() { return <main><Banner /><p>${'hello '.repeat(250)}</p></main>; }
  `);
  write('src/pages/dynamic-loader.tsx', `
    import { readFileSync } from 'node:fs';
    import { join } from 'node:path';
    export const page = { mode: 'static', title: 'Dynamic' };
    export function loader() {
      return { token: readFileSync(join(process.cwd(), 'data.txt'), 'utf8').trim() };
    }
    export default function Dyn() { return <main>loader-page ${'pad '.repeat(300)}</main>; }
  `);
  write('data.txt', 'token-alpha');
  write('src/api/ping.ts', `export function GET(_req, reply) { return reply.json({ v: 1 }); }\n`);
  write('src/actions/items.ts', `export async function createItem(name) { return { name }; }\n`);
  return root;
}

async function runBuild(root: string): Promise<any[]> {
  esbuildCalls.length = 0;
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
  return [...esbuildCalls];
}

describe('vura build incremental cache', () => {
  it('reuses every esbuild stage on an unchanged warm build and refreshes dynamic loaders', async () => {
    const root = createFixture();
    const coldCalls = await runBuild(root);
    expect(coldCalls.length).toBeGreaterThanOrEqual(4);
    expect(readFileSync(join(root, 'dist/static/dynamic-loader/index.html'), 'utf8')).toContain('token-alpha');
    expect(brotliDecompressSync(readFileSync(join(root, 'dist/static/dynamic-loader/index.html.br'))).toString('utf8')).toContain('token-alpha');

    // Unchanged sources, but external data read by a build-time loader changes.
    writeFileSync(join(root, 'data.txt'), 'token-beta');
    const warmCalls = await runBuild(root);
    expect(warmCalls.length).toBe(0);
    const updatedHtml = readFileSync(join(root, 'dist/static/dynamic-loader/index.html'), 'utf8');
    expect(updatedHtml).toContain('token-beta');
    expect(brotliDecompressSync(readFileSync(join(root, 'dist/static/dynamic-loader/index.html.br'))).toString('utf8')).toContain('token-beta');
  }, 60_000);

  it('invalidates only affected stages on API edits and invalidates transitive component edits', async () => {
    const root = createFixture();
    await runBuild(root);

    // Edit API only: browser and prerender caches should stay hit.
    writeFileSync(join(root, 'src/api/ping.ts'), `export function GET(_req, reply) { return reply.json({ v: 2 }); }\n`);
    const apiEditCalls = await runBuild(root);
    expect(apiEditCalls.length).toBeGreaterThan(0);
    expect(apiEditCalls.some(c => String(c.outdir ?? '').includes('_then/pages'))).toBe(false);
    expect(apiEditCalls.some(c => String(c.outdir ?? '').includes('.page-tmp'))).toBe(false);
    expect(readFileSync(join(root, 'dist/server/api/ping.js'), 'utf8')).toContain('v: 2');

    // Edit transitive shared component: browser, prerender, and server bundles must update.
    writeFileSync(join(root, 'src/components/Banner.tsx'), `export function Banner() { return <header>banner-v2</header>; }\n`);
    const compEditCalls = await runBuild(root);
    expect(compEditCalls.some(c => String(c.outdir ?? '').includes('_then/pages'))).toBe(true);
    expect(compEditCalls.some(c => String(c.outdir ?? '').includes('.page-tmp'))).toBe(true);
    expect(readFileSync(join(root, 'dist/static/index.html'), 'utf8')).toContain('banner-v2');

    // Edit action export list: browser stage must invalidate even if page file is untouched.
    writeFileSync(join(root, 'src/actions/items.ts'), `export async function createItem(name) { return { name }; }\nexport async function deleteItem(id) { return { id }; }\n`);
    const actionEditCalls = await runBuild(root);
    expect(actionEditCalls.some(c => String(c.outdir ?? '').includes('_then/pages'))).toBe(true);
  }, 60_000);

  it('recovers cleanly from corrupt cache metadata or missing cached artifacts and respects VURA_NO_CACHE', async () => {
    const root = createFixture();
    await runBuild(root);

    const cacheDir = join(root, '.vura/cache/build');
    writeFileSync(join(cacheDir, 'browser.json'), '{not-valid-json');
    rmSync(join(cacheDir, 'server-entry/entry.js'), { force: true });
    const recoveredCalls = await runBuild(root);
    expect(recoveredCalls.some(c => String(c.outdir ?? '').includes('_then/pages'))).toBe(true);
    expect(recoveredCalls.some(c => String(c.outfile ?? '').endsWith('entry.js'))).toBe(true);
    expect(existsSync(join(root, 'dist/server/entry.js'))).toBe(true);

    // Deleting a route prunes its output on warm build.
    rmSync(join(root, 'src/api/ping.ts'));
    await runBuild(root);
    expect(existsSync(join(root, 'dist/server/api/ping.js'))).toBe(false);

    // VURA_NO_CACHE=1 forces full rebuild.
    process.env.VURA_NO_CACHE = '1';
    const noCacheCalls = await runBuild(root);
    expect(noCacheCalls.length).toBeGreaterThanOrEqual(4);
  }, 60_000);

  it('invalidates cached stages when a shadowing file is added or tsconfig paths change', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vura-cli-build-cache-resolve-'));
    tempRoots.add(root);
    mkdirSync(join(root, 'node_modules'));
    symlinkSync(fileURLToPath(new URL('../node_modules/what-framework', import.meta.url)), join(root, 'node_modules/what-framework'), 'junction');
    const write = (rel: string, contents: string) => {
      mkdirSync(join(root, rel, '..'), { recursive: true });
      writeFileSync(join(root, rel), contents);
    };
    write('package.json', JSON.stringify({ type: 'module' }) + '\n');
    write('tsconfig.json', JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: { '@lib/*': ['src/lib-a/*'] },
      },
    }) + '\n');
    write('src/components/Banner/index.tsx', `export function Banner() { return <header>banner-dir</header>; }\n`);
    write('src/lib-a/msg.ts', `export const msg = 'from-lib-a';\n`);
    write('src/lib-b/msg.ts', `export const msg = 'from-lib-b';\n`);
    write('src/pages/index.tsx', `
      import { Banner } from '../components/Banner';
      import { msg } from '@lib/msg';
      export const page = { mode: 'hybrid', title: 'Resolve' };
      export default function Home() { return <main><Banner /><p>{msg}</p></main>; }
    `);

    await runBuild(root);
    expect(readFileSync(join(root, 'dist/static/index.html'), 'utf8')).toContain('banner-dir');
    expect(readFileSync(join(root, 'dist/static/index.html'), 'utf8')).toContain('from-lib-a');

    // Add a sibling file that shadows Banner/index.tsx without touching Banner/index.tsx or index.tsx.
    write('src/components/Banner.tsx', `export function Banner() { return <header>banner-file</header>; }\n`);
    const shadowCalls = await runBuild(root);
    expect(shadowCalls.length).toBeGreaterThan(0);
    expect(readFileSync(join(root, 'dist/static/index.html'), 'utf8')).toContain('banner-file');

    // Change tsconfig.json paths from lib-a to lib-b without touching source files.
    write('tsconfig.json', JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: { '@lib/*': ['src/lib-b/*'] },
      },
    }) + '\n');
    const tsconfigCalls = await runBuild(root);
    expect(tsconfigCalls.length).toBeGreaterThan(0);
    expect(readFileSync(join(root, 'dist/static/index.html'), 'utf8')).toContain('from-lib-b');
  }, 60_000);
});
