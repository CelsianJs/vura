/**
 * What a static request costs in filesystem calls on the Node server. Each
 * static dir's real path is resolved once at start, a miss costs one stat per
 * candidate, and a hit on a precompressed copy reuses the lookup made for that
 * file version: one realpath for the symlink guard, one stat, and the open and
 * fstat that confirm the copy is unchanged.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { request } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { brotliCompressSync } from 'node:zlib';

const counter = vi.hoisted(() => ({ on: false, calls: new Map<string, number>() }));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const counted = <T extends (...args: any[]) => any>(name: string, fn: T): T =>
    ((...args: Parameters<T>) => {
      if (counter.on) counter.calls.set(name, (counter.calls.get(name) ?? 0) + 1);
      return fn(...args);
    }) as T;
  return {
    ...fs,
    realpathSync: counted('realpathSync', fs.realpathSync),
    statSync: counted('statSync', fs.statSync),
    lstatSync: counted('lstatSync', fs.lstatSync),
    openSync: counted('openSync', fs.openSync),
    fstatSync: counted('fstatSync', fs.fstatSync),
  };
});

const { startVuraServer } = await import('../src/runtime/server.js');

let root: string;
let server: Awaited<ReturnType<typeof startVuraServer>>;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'vura-static-fs-calls-'));
  const pub = join(root, 'public');
  const stat = join(root, 'static');
  mkdirSync(pub, { recursive: true });
  mkdirSync(join(stat, 'about'), { recursive: true });
  const css = 'body{color:red}\n'.repeat(200);
  writeFileSync(join(pub, 'app.css'), css);
  writeFileSync(join(pub, 'app.css.br'), brotliCompressSync(css));
  const past = new Date(Date.now() - 60_000);
  utimesSync(join(pub, 'app.css'), past, past);
  writeFileSync(join(stat, 'about', 'index.html'), '<h1>about</h1>');
  server = await startVuraServer({ port: 0, host: '127.0.0.1', apiRoutes: [], pages: [], staticDirs: [pub, stat], installSignalHandlers: false });
});

afterAll(async () => {
  await server?.close();
  rmSync(root, { recursive: true, force: true });
});

function get(path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.port, path, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode!));
    });
    req.on('error', reject);
    req.end();
  });
}

async function callsFor(path: string, headers: Record<string, string> = {}): Promise<{ status: number; calls: Record<string, number> }> {
  await get(path, headers);
  counter.calls.clear();
  counter.on = true;
  const status = await get(path, headers);
  counter.on = false;
  return { status, calls: Object.fromEntries(counter.calls) };
}

describe('filesystem calls per static request', () => {
  it('a precompressed hit: one realpath and one stat for the file, open and fstat for the copy', async () => {
    expect(await callsFor('/app.css', { 'accept-encoding': 'br' })).toEqual({
      status: 200,
      calls: { realpathSync: 1, statSync: 1, openSync: 1, fstatSync: 1 },
    });
  });

  it('a prerendered page: a stat per candidate, one realpath', async () => {
    expect(await callsFor('/about')).toEqual({ status: 200, calls: { statSync: 3, realpathSync: 1 } });
  });

  it('a miss in every static dir: one stat per dir, no realpath', async () => {
    expect(await callsFor('/missing.txt')).toEqual({ status: 404, calls: { statSync: 2 } });
  });
});
