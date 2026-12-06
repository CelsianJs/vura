import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, request, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { brotliCompressSync, brotliDecompressSync, gunzipSync } from 'node:zlib';
import { serveStaticIfFound } from '../src/runtime/server.js';
import { precompressStaticAssets } from '../src/precompress.js';

// What a production build serves: public/ first, then dist/static, with the
// precompressed copies `vura build` writes next to each compressible file.
let root: string;
let server: Server;
let port: number;
const BUNDLE = '/_then/pages/app.0123456789ab.js';
// A split build's entry and chunk, named with esbuild's 8-character hash.
const SPLIT_ENTRY = '/_then/pages/app.AB23CD45.js';
const CHUNK = '/_then/pages/_chunks/chunk.ZZ7Q2MXA.js';
const bundleSource = `export const app = ${JSON.stringify('x'.repeat(4000))};\n`;
const pageSource = `<!doctype html><html><body>${'<p>static page</p>'.repeat(200)}</body></html>`;

function get(path: string, acceptEncoding?: string, method = 'GET'): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: acceptEncoding === undefined ? {} : { 'accept-encoding': acceptEncoding } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'vura-static-precompressed-'));
  const publicDir = join(root, 'dist', 'public');
  const staticDir = join(root, 'dist', 'static');
  mkdirSync(join(staticDir, '_then', 'pages', '_chunks'), { recursive: true });
  mkdirSync(join(staticDir, 'about'), { recursive: true });
  mkdirSync(publicDir, { recursive: true });
  writeFileSync(join(staticDir, BUNDLE.slice(1)), bundleSource);
  for (const file of [SPLIT_ENTRY, CHUNK, '/_then/pages/_chunks/chunk.zz7q2mxa.js', '/_then/pages/_chunks/notes.js']) {
    writeFileSync(join(staticDir, file.slice(1)), bundleSource);
  }
  writeFileSync(join(staticDir, 'about', 'index.html'), pageSource);
  writeFileSync(join(staticDir, 'tiny.js'), 'export {};\n');
  writeFileSync(join(staticDir, 'edited.js'), bundleSource);
  writeFileSync(join(staticDir, 'linked.js'), bundleSource);
  writeFileSync(join(publicDir, 'logo.svg'), `<svg xmlns="http://www.w3.org/2000/svg">${'<g/>'.repeat(500)}</svg>`);
  // Outside every static dir: must never be served, under any name.
  writeFileSync(join(root, 'dist', 'secret.js'), 'secret');
  writeFileSync(join(root, 'dist', 'secret.js.br'), 'secret-br');

  await precompressStaticAssets([staticDir, publicDir]);

  // A file edited after the build: its compressed copies are older than it.
  const past = new Date(Date.now() - 60_000);
  utimesSync(join(staticDir, 'edited.js.br'), past, past);
  utimesSync(join(staticDir, 'edited.js.gz'), past, past);
  writeFileSync(join(staticDir, 'edited.js'), bundleSource.replace('x', 'y'));
  // A compressed "copy" that is a symlink out of the static dir.
  rmSync(join(staticDir, 'linked.js.br'));
  symlinkSync(join(root, 'dist', 'secret.js.br'), join(staticDir, 'linked.js.br'));

  server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    if (await serveStaticIfFound([publicDir, staticDir], url.pathname, req.method!, res, 0, false, req.headers['accept-encoding'])) return;
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

describe('precompressed static assets', () => {
  it('writes brotli and gzip copies only for compressible files above the size threshold', () => {
    const staticDir = join(root, 'dist', 'static');
    expect(existsSync(join(staticDir, BUNDLE.slice(1) + '.br'))).toBe(true);
    expect(existsSync(join(staticDir, BUNDLE.slice(1) + '.gz'))).toBe(true);
    expect(existsSync(join(staticDir, 'about', 'index.html.br'))).toBe(true);
    expect(existsSync(join(root, 'dist', 'public', 'logo.svg.gz'))).toBe(true);
    expect(existsSync(join(staticDir, 'tiny.js.br'))).toBe(false);
  });

  it.each([
    ['br', 'br'],
    ['gzip', 'gzip'],
    ['gzip, deflate, br', 'br'],
    ['br;q=0, gzip', 'gzip'],
    ['*', 'br'],
  ])('Accept-Encoding: %s is answered with %s and the original bytes', async (accept, encoding) => {
    const res = await get(BUNDLE, accept);
    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe(encoding);
    expect(res.headers['content-type']).toBe('application/javascript');
    expect(res.headers['content-length']).toBe(String(res.body.length));
    expect(res.headers.vary).toBe('Accept-Encoding');
    const decoded = encoding === 'br' ? brotliDecompressSync(res.body) : gunzipSync(res.body);
    expect(decoded.toString()).toBe(bundleSource);
    expect(res.body.length).toBeLessThan(bundleSource.length);
  });

  it.each([[undefined], ['identity'], ['deflate'], ['br;q=0, gzip;q=0']])('Accept-Encoding: %s gets the file as it is', async (accept) => {
    const res = await get(BUNDLE, accept);
    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.headers['content-length']).toBe(String(bundleSource.length));
    expect(res.headers.vary).toBe('Accept-Encoding');
    expect(res.body.toString()).toBe(bundleSource);
  });

  it('answers HEAD with the headers of the encoding GET would send, and no body', async () => {
    const res = await get(BUNDLE, 'br', 'HEAD');
    expect(res.headers['content-encoding']).toBe('br');
    expect(Number(res.headers['content-length'])).toBe(readFileSync(join(root, 'dist', 'static', BUNDLE.slice(1) + '.br')).length);
    expect(res.body.length).toBe(0);
  });

  it('caches content-hashed client bundles for a year and makes HTML revalidate', async () => {
    expect((await get(BUNDLE, 'br')).headers['cache-control']).toBe('public, max-age=31536000, immutable');
    const page = await get('/about/', 'br');
    expect(page.headers['content-encoding']).toBe('br');
    expect(page.headers['cache-control']).toBe('public, max-age=0, must-revalidate');
    expect(brotliDecompressSync(page.body).toString()).toBe(pageSource);
    expect((await get('/tiny.js', 'br')).headers['cache-control']).toBe('public, max-age=0, must-revalidate');
  });

  it('caches the entries and chunks of a split build for a year, and only names that carry a hash', async () => {
    expect((await get(SPLIT_ENTRY, 'br')).headers['cache-control']).toBe('public, max-age=31536000, immutable');
    const chunk = await get(CHUNK, 'br');
    expect(chunk.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(chunk.headers['content-encoding']).toBe('br');
    // esbuild's hash is upper-case base32; anything else is an ordinary file.
    expect((await get('/_then/pages/_chunks/chunk.zz7q2mxa.js')).headers['cache-control']).toBe('public, max-age=0, must-revalidate');
    expect((await get('/_then/pages/_chunks/notes.js')).headers['cache-control']).toBe('public, max-age=0, must-revalidate');
  });

  it('never serves a compressed copy older than its file', async () => {
    const res = await get('/edited.js', 'br, gzip');
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body.toString()).toBe(bundleSource.replace('x', 'y'));
  });

  it('refuses traversal to a compressed name and ignores a compressed copy that links outside', async () => {
    for (const path of ['/../secret.js.br', '/%2e%2e/secret.js.br', '/..%2fsecret.js.br', '/_then/../../secret.js']) {
      const res = await get(path, 'br');
      expect(res.status, path).toBe(404);
    }
    const linked = await get('/linked.js', 'br');
    expect(linked.status).toBe(200);
    expect(linked.headers['content-encoding']).toBeUndefined();
    expect(linked.body.toString()).toBe(bundleSource);
  });
});

describe('choosing an encoding by q-value', () => {
  it.each([
    ['gzip;q=1, br;q=0.5', 'gzip'],
    ['br;q=0.5, gzip', 'gzip'],
    ['gzip, br;q=0.9', 'gzip'],
    ['gzip;q=0.5, br;q=0.5', 'br'],
    ['gzip, br', 'br'],
    ['*;q=0.5, gzip;q=0.6', 'gzip'],
  ])('Accept-Encoding: %s gets %s', async (accept, encoding) => {
    const res = await get(BUNDLE, accept);
    expect(res.headers['content-encoding']).toBe(encoding);
  });
});

describe('precompressed copies changed after they were first served', () => {
  const staticDir = () => join(root, 'dist', 'static');
  const source = (tag: string) => `export const v = ${JSON.stringify(tag.repeat(2000))};\n`;

  async function fresh(name: string, tag: string): Promise<void> {
    writeFileSync(join(staticDir(), name), source(tag));
    await precompressStaticAssets([staticDir()]);
    const res = await get(`/${name}`, 'br');
    expect(res.headers['content-encoding']).toBe('br');
    expect(brotliDecompressSync(res.body).toString()).toBe(source(tag));
  }

  it('notices a copy deleted since, and sends the file as it is', async () => {
    await fresh('gone.js', 'a');
    rmSync(join(staticDir(), 'gone.js.br'));
    const res = await get('/gone.js', 'br');
    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body.toString()).toBe(source('a'));
  });

  it('notices a copy replaced since, and sends the new one with its own length', async () => {
    await fresh('swapped.js', 'a');
    const replacement = brotliCompressSync(Buffer.from(source('a') + '// longer\n'));
    writeFileSync(join(staticDir(), 'swapped.js.br'), replacement);
    const future = new Date(Date.now() + 60_000);
    utimesSync(join(staticDir(), 'swapped.js.br'), future, future);
    const res = await get('/swapped.js', 'br');
    expect(res.headers['content-encoding']).toBe('br');
    expect(res.headers['content-length']).toBe(String(replacement.length));
    expect(brotliDecompressSync(res.body).toString()).toBe(source('a') + '// longer\n');
  });

  it('refuses a copy swapped since for a symlink that leaves the static dir', async () => {
    await fresh('escape.js', 'a');
    rmSync(join(staticDir(), 'escape.js.br'));
    symlinkSync(join(root, 'dist', 'secret.js.br'), join(staticDir(), 'escape.js.br'));
    const res = await get('/escape.js', 'br');
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body.toString()).toBe(source('a'));
  });

  it('ignores a copy once its file is edited in place and is newer than it', async () => {
    await fresh('edited-later.js', 'a');
    writeFileSync(join(staticDir(), 'edited-later.js'), source('b'));
    const future = new Date(Date.now() + 120_000);
    utimesSync(join(staticDir(), 'edited-later.js'), future, future);
    const res = await get('/edited-later.js', 'br, gzip');
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body.toString()).toBe(source('b'));
  });
});
