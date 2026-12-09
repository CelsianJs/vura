import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

// Every esbuild.build() call the CLI and core make, in order. Core reaches
// esbuild through its own dynamic import, which this mock also answers.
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
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
    tempRoots.delete(root);
  }
});

/**
 * An app with `n` pages of every mode, a layout over the build-time and hybrid
 * pages, `n` serverless routes, `n` task routes, an action module and
 * middleware.
 */
function writeApp(n: number): string {
  const root = mkdtempSync(join(tmpdir(), 'vura-cli-build-batching-'));
  tempRoots.add(root);
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(fileURLToPath(new URL('../node_modules/what-framework', import.meta.url)), join(root, 'node_modules/what-framework'), 'junction');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');
  const write = (rel: string, contents: string) => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), contents);
  };

  write('src/pages/_layout.tsx', `
let renders = 0;
export default function Layout({ children }) {
  renders++;
  return <div class="shell" data-renders={String(renders)}>{children}</div>;
}
`);
  for (const mode of ['static', 'client', 'hybrid', 'server']) {
    for (let i = 0; i < n; i++) {
      write(`src/pages/${mode}/p${i}.tsx`, `
export const page = { mode: '${mode}', title: '${mode} ${i}' };
export default function Page() {
  return <main>${mode} page ${i}</main>;
}
`);
    }
  }
  for (let i = 0; i < n; i++) {
    write(`src/api/r${i}.ts`, `
export const kind = 'serverless';
export function GET(_req, reply) { return reply.json({ route: ${i} }); }
`);
    write(`src/api/tasks/t${i}.ts`, `
export const route = { kind: 'task', retries: 0, timeout: 30_000 };
export async function POST(ctx) { return { task: ${i}, attempt: ctx.attempt }; }
`);
  }
  write('src/actions/todo.ts', `export async function add(text) { return { text }; }\n`);
  write('src/middleware.ts', `export default async function middleware(_req, _reply, next) { return next(); }\n`);
  return root;
}

async function buildApp(root: string): Promise<any[]> {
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

/** Absolute source paths of every entry point a call bundled. */
function entryPathsOf(call: any): string[] {
  if (call.stdin) return [`stdin:${call.stdin.resolveDir}`];
  if (Array.isArray(call.entryPoints)) return call.entryPoints.map((e: any) => (typeof e === 'string' ? e : e.in));
  return Object.values(call.entryPoints ?? {}) as string[];
}

describe('vura build esbuild batching', () => {
  it('makes the same number of esbuild calls however many pages and routes the app has', async () => {
    const small = await buildApp(writeApp(1));
    const large = await buildApp(writeApp(5));

    expect(large.length).toBe(small.length);
    // One call each: browser entries, build-time modules, server modules,
    // route modules, task entries, server entry, and the Worker functions
    // (pages, actions, middleware and the API functions' middleware).
    expect(large.length).toBeLessThanOrEqual(7);
  }, 60_000);

  it('fails the build with the bundler error when a server module is broken', async () => {
    const root = writeApp(2);
    writeFileSync(join(root, 'src/api/r1.ts'), 'export function GET( {\n');

    await expect(buildApp(root)).rejects.toThrow(/src\/api\/r1\.ts/);
  }, 60_000);

  it('bundles each build-time page and layout once and renders every page inside the layout', async () => {
    const root = writeApp(3);
    const calls = await buildApp(root);

    const prerenderCalls = calls.filter(c => String(c.outdir ?? c.outfile ?? '').includes('.page-tmp'));
    const bundled = prerenderCalls.flatMap(entryPathsOf);
    const layout = join(root, 'src/pages/_layout.tsx');
    expect(bundled.filter(p => p === layout)).toHaveLength(1);
    expect(new Set(bundled).size).toBe(bundled.length);

    // One layout module instance served all six static and hybrid pages, as in
    // the production server; every page still rendered inside it.
    const renders: number[] = [];
    for (const mode of ['static', 'hybrid']) {
      for (let i = 0; i < 3; i++) {
        const html = readFileSync(join(root, 'dist/static', mode, `p${i}`, 'index.html'), 'utf8');
        expect(html).toContain(`<main>${mode} page ${i}</main>`);
        renders.push(Number(html.match(/data-renders="(\d+)"/)?.[1]));
      }
    }
    expect(renders.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
  }, 60_000);
});
