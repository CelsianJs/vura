/**
 * vura.config `api.bodyLimit` reaches Celsian's bodyLimit in the built Node
 * server and in `vura dev`, and a bad value stops at config load.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildManifest } from '@celsian/vura-core';
import { buildCommand } from '../src/commands/build.js';
import { startStandaloneServer } from '../src/commands/dev.js';
import { loadConfig } from '../src/config-loader.js';

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ type: 'module' }) + '\n',
  'vura.config.js': 'export default { api: { bodyLimit: 64 } };\n',
  'src/api/echo.ts': 'export function POST(req) { return { length: JSON.stringify(req.body).length }; }\n',
};

let root: string;
let prod: ChildProcess | undefined;
let prodBase: string;

function writeProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'vura-body-limit-'));
  mkdirSync(join(dir, 'node_modules'));
  symlinkSync(fileURLToPath(new URL('../node_modules/what-framework', import.meta.url)), join(dir, 'node_modules/what-framework'), 'junction');
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  return dir;
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

function post(base: string, bytes: number): Promise<Response> {
  return fetch(`${base}/api/echo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify('x'.repeat(bytes - 2)),
  });
}

beforeAll(async () => {
  root = writeProject(FILES);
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
  for (let i = 0; ; i++) {
    try {
      await fetch(prodBase + '/');
      break;
    } catch {
      if (i > 100 || prod.exitCode !== null) throw new Error(`server did not start:\n${output}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}, 60_000);

afterAll(async () => {
  if (prod && prod.exitCode === null) {
    const exited = new Promise((r) => prod!.once('exit', r));
    prod.kill('SIGTERM');
    await exited;
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('vura.config api.bodyLimit', () => {
  it('is written into the server entry, which answers a larger body with a 413', async () => {
    expect(readFileSync(join(root, 'dist/server/entry.js'), 'utf8')).toMatch(/bodyLimit: 64\b/);
    const over = await post(prodBase, 65);
    expect(over.status).toBe(413);
    expect(await over.text()).toContain('exceeds the 64 byte limit');
    const at = await post(prodBase, 64);
    expect(at.status).toBe(200);
    expect(await at.json()).toEqual({ length: 64 });
  });

  it('applies in vura dev', async () => {
    const dev = await startStandaloneServer(await buildManifest(root), {
      port: 0, host: '127.0.0.1', projectRoot: root, bodyLimit: (await loadConfig(root)).api?.bodyLimit,
    });
    try {
      const base = `http://127.0.0.1:${dev.port}`;
      expect((await post(base, 65)).status).toBe(413);
      expect((await post(base, 64)).status).toBe(200);
    } finally {
      await dev.close();
    }
  });

  it.each([["'1mb'", '"1mb"'], ['-1', '-1'], ['1.5', '1.5']])('rejects %s when the config loads', async (literal, shown) => {
    const dir = writeProject({ 'package.json': FILES['package.json']!, 'vura.config.js': `export default { api: { bodyLimit: ${literal} } };\n` });
    try {
      await expect(loadConfig(dir)).rejects.toThrow(
        `[vura] vura.config api.bodyLimit must be a whole number of bytes, 0 or more (0 turns the limit off); got ${shown}.`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
