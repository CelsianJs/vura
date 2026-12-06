/**
 * `vura dev` and the production server must pick the same page and API route
 * for the same URL.
 *
 * Both used to differ: dev matched pages first-match in `readdir` order, so
 * `[id].tsx` shadowed a concrete sibling such as `item-03.tsx` (`[` sorts
 * before letters), while production ranks routes by specificity. The
 * production streaming path had the same first match over its streaming pages
 * only, so a streaming `[id]` page took a URL a concrete sibling owns.
 *
 * The fixture is built once, then served by the real standalone dev server and
 * by `node dist/server/entry.js`, and both answer the same requests.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildManifest } from '@celsian/vura-core';
import { buildCommand } from '../src/commands/build.js';
import { startStandaloneServer } from '../src/commands/dev.js';

const page = (who: string, extra = '') => `
export const page = { mode: 'server'${extra} };
export default function Page({ params }) {
  return <main>{'who:${who}:' + JSON.stringify(params ?? {})}</main>;
}
`;

const api = (who: string) => `
export function GET(req) {
  return { who: '${who}', params: req.params ?? {} };
}
`;

const FILES: Record<string, string> = {
  // Listed by readdir as `[...rest]`, `[id]`, `item-03`: the concrete page last.
  'src/pages/items/item-03.tsx': page('concrete'),
  'src/pages/items/[id].tsx': page('dynamic'),
  'src/pages/items/[...rest].tsx': page('catchall'),
  // A streaming dynamic page next to a concrete page that does not stream.
  'src/pages/live/latest.tsx': page('live-concrete'),
  'src/pages/live/[id].tsx': page('live-dynamic', ', streaming: true'),
  'src/api/things/special.ts': api('special'),
  'src/api/things/[id].ts': api('id'),
  'src/api/things/[...rest].ts': api('rest'),
};

const PAGE_CASES: Array<[string, string]> = [
  ['/items/item-03', 'concrete'],
  ['/items/item-04', 'dynamic'],
  ['/items/a/b', 'catchall'],
  ['/live/latest', 'live-concrete'],
  ['/live/7', 'live-dynamic'],
];

const API_CASES: Array<[string, string]> = [
  ['/api/things/special', 'special'],
  ['/api/things/42', 'id'],
  ['/api/things/a/b', 'rest'],
];

let root: string;
let dev: Awaited<ReturnType<typeof startStandaloneServer>> | undefined;
let prod: ChildProcess | undefined;
let devBase = '';
let prodBase = '';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(base: string, child: ChildProcess, output: () => string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error(`production server exited:\n${output()}`);
    try {
      await fetch(base + '/items/item-03');
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(`production server did not start:\n${output()}`);
}

async function whoIsPage(base: string, path: string): Promise<string> {
  const res = await fetch(base + path);
  const html = await res.text();
  return `${res.status} ${html.match(/who:([a-z-]+):/)?.[1] ?? '(no page)'}`;
}

async function whoIsApi(base: string, path: string): Promise<string> {
  const res = await fetch(base + path);
  const body = await res.json().catch(() => ({})) as { who?: string };
  return `${res.status} ${body.who ?? '(no route)'}`;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'vura-route-order-'));
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(fileURLToPath(new URL('../node_modules/what-framework', import.meta.url)), join(root, 'node_modules/what-framework'), 'junction');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');
  for (const [file, content] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }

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

  const port = await freePort();
  prodBase = `http://127.0.0.1:${port}`;
  let output = '';
  prod = spawn(process.execPath, ['dist/server/entry.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'production' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  prod.stdout!.on('data', (chunk) => { output += chunk; });
  prod.stderr!.on('data', (chunk) => { output += chunk; });
  await waitForServer(prodBase, prod, () => output);

  dev = await startStandaloneServer(await buildManifest(root), { port: 0, host: '127.0.0.1', projectRoot: root });
  devBase = `http://127.0.0.1:${dev.port}`;
}, 60_000);

afterAll(async () => {
  await dev?.close();
  if (prod && prod.exitCode === null) {
    const exited = new Promise((r) => prod!.once('exit', r));
    prod.kill('SIGTERM');
    await exited;
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('route ranking in vura dev and the production server', () => {
  it.each(PAGE_CASES)('page %s is %s in both', async (path, expected) => {
    expect(await whoIsPage(prodBase, path)).toBe(`200 ${expected}`);
    expect(await whoIsPage(devBase, path)).toBe(`200 ${expected}`);
  });

  it.each(API_CASES)('API route %s is %s in both', async (path, expected) => {
    expect(await whoIsApi(prodBase, path)).toBe(`200 ${expected}`);
    expect(await whoIsApi(devBase, path)).toBe(`200 ${expected}`);
  });
});
