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

describe('vura build esbuild batching', () => {
  it('makes the same number of esbuild calls however many pages and routes the app has', async () => {
    // Build-time rendering still bundles one module per call.
    const notPrerender = (call: any) => !String(call.outdir ?? call.outfile ?? '').includes('.page-tmp');
    const small = (await buildApp(writeApp(1))).filter(notPrerender);
    const large = (await buildApp(writeApp(5))).filter(notPrerender);

    expect(large.length).toBe(small.length);
    // One call each: browser entries, server modules, route modules, task
    // entries, server entry.
    expect(large.length).toBeLessThanOrEqual(5);
  }, 60_000);
});
