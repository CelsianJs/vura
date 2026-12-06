/**
 * The default security headers in a Cloudflare Worker artifact: on every
 * response the Worker builds, and, through `assets/_headers`, on the files
 * Workers Static Assets answers before the Worker runs.
 */

import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { cloudflareAdapter, createWorkerHandler } from '../src/index.js';
import type { AdapterBuildContext, ApiRoute, SecurityConfig } from '@celsian/vura-core';

function runModuleJson(entryPath: string, body: string): any {
  const source = `const mod = await import(${JSON.stringify(pathToFileURL(entryPath).href)});
${body}`;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8' }));
}

const route: ApiRoute = { filePath: 'src/api/item.ts', urlPattern: '/api/item', methods: ['GET', 'POST'], kind: 'serverless', config: {} };

async function buildWorker(security?: SecurityConfig, userHeaders?: string) {
  const root = mkdtempSync(join(tmpdir(), 'vura-cf-security-'));
  mkdirSync(join(root, 'src', 'api'), { recursive: true });
  writeFileSync(join(root, 'src', 'api', 'item.ts'), `
export function GET(_req: any, reply: any) { return reply.json({ ok: true }); }
export function POST(_req: any, reply: any) { reply.header('x-frame-options', 'DENY'); return reply.json({ ok: true }); }
`);
  const outDir = join(root, 'dist');
  mkdirSync(join(outDir, 'public'), { recursive: true });
  writeFileSync(join(outDir, 'public', 'robots.txt'), 'User-agent: *\n');
  if (userHeaders) writeFileSync(join(outDir, 'public', '_headers'), userHeaders);
  const ctx: AdapterBuildContext = {
    serverEntry: join(outDir, 'server', 'entry.js'),
    clientDir: join(outDir, 'client'),
    manifest: { api: [route], pages: [], layouts: [], timestamp: new Date().toISOString() },
    projectRoot: root,
    outDir,
    security,
  };
  await cloudflareAdapter({ name: 'test-worker', compatibilityDate: '2026-05-10' }).buildEnd(ctx);
  return { root, workerDir: join(outDir, 'cloudflare') };
}

const PROBE = `
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };
const pick = (r) => ({ status: r.status, xcto: r.headers.get('x-content-type-options'), rp: r.headers.get('referrer-policy'), xfo: r.headers.get('x-frame-options') });
const out = {};
for (const [key, method, path] of [['ok', 'GET', '/api/item'], ['framed', 'POST', '/api/item'], ['notAllowed', 'DELETE', '/api/item'], ['notFound', 'GET', '/nope'], ['health', 'GET', '/__health']]) {
  out[key] = pick(await mod.default.fetch(new Request('https://example.com' + path, { method }), {}, ctx));
}
console.log(JSON.stringify(out));
`;

describe('cloudflareAdapter security headers', () => {
  it('sends the defaults on every Worker response and keeps a route-set header', async () => {
    const { root, workerDir } = await buildWorker();
    try {
      const out = runModuleJson(join(workerDir, 'entry.js'), PROBE);
      for (const key of ['ok', 'notAllowed', 'notFound', 'health']) {
        expect(out[key], key).toMatchObject({ xcto: 'nosniff', rp: 'strict-origin-when-cross-origin', xfo: 'SAMEORIGIN' });
      }
      expect(out.notFound.status).toBe(404);
      expect(out.framed.xfo).toBe('DENY');
      expect(readFileSync(join(workerDir, 'assets', '_headers'), 'utf8')).toBe(
        '/*\n  x-content-type-options: nosniff\n  referrer-policy: strict-origin-when-cross-origin\n  x-frame-options: SAMEORIGIN\n',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('follows vura.config security, and leaves the project\'s own _headers rules alone', async () => {
    const { root, workerDir } = await buildWorker(
      { headers: { 'referrer-policy': false } },
      '/admin/*\n  X-Frame-Options: DENY\n',
    );
    try {
      const out = runModuleJson(join(workerDir, 'entry.js'), PROBE);
      expect(out.ok).toMatchObject({ xcto: 'nosniff', rp: null, xfo: 'SAMEORIGIN' });
      expect(readFileSync(join(workerDir, 'assets', '_headers'), 'utf8')).toBe(
        '/admin/*\n  X-Frame-Options: DENY\n\n/*\n  x-content-type-options: nosniff\n',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('sends none with security.headers false', async () => {
    const { root, workerDir } = await buildWorker({ headers: false });
    try {
      const out = runModuleJson(join(workerDir, 'entry.js'), PROBE);
      expect(out.ok).toMatchObject({ xcto: null, rp: null, xfo: null });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('createWorkerHandler security headers', () => {
  const ctx = { waitUntil() {}, passThroughOnException() {} } as any;

  it("adds the defaults to the app's response, including an immutable one, and keeps a header the app set", async () => {
    const plain = await createWorkerHandler({ handle: () => new Response('hi') }).fetch(new Request('https://x.test/'), {}, ctx);
    expect(plain.headers.get('x-content-type-options')).toBe('nosniff');
    expect(plain.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(plain.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    const redirect = await createWorkerHandler({ handle: () => Response.redirect('https://x.test/next', 302) })
      .fetch(new Request('https://x.test/'), {}, ctx);
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('location')).toBe('https://x.test/next');
    expect(redirect.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    const framed = await createWorkerHandler({
      handle: () => new Response('hi', { headers: { 'X-Frame-Options': 'DENY' } }),
    }).fetch(new Request('https://x.test/'), {}, ctx);
    expect(framed.headers.get('x-frame-options')).toBe('DENY');
  });

  it('follows options.security, and refuses a bad value when created', async () => {
    const off = await createWorkerHandler({ handle: () => new Response('hi') }, { security: { headers: false } })
      .fetch(new Request('https://x.test/'), {}, ctx);
    expect(off.headers.get('x-frame-options')).toBeNull();
    expect(() => createWorkerHandler({ handle: () => new Response('hi') }, { security: { headers: 'no' as any } }))
      .toThrow(/createWorkerHandler security\.headers/);
  });
});
