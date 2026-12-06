/**
 * `vura dev` serves public/ with the production server's policy: Cache-Control
 * from `static.publicCacheControl` (must-revalidate by default), a weak ETag
 * and Last-Modified, a 304 for a matching validator, and the same symlink
 * guard. It used to send `no-cache` with no validator, and served a symlink
 * that points outside public/.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildManifest } from '@celsian/vura-core';
import { startStandaloneServer } from '../src/commands/dev.js';

let root: string;
let outside: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'vura-dev-public-'));
  outside = mkdtempSync(join(tmpdir(), 'vura-dev-outside-'));
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(fileURLToPath(new URL('../node_modules/what-framework', import.meta.url)), join(root, 'node_modules/what-framework'), 'junction');
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ type: 'module' }) + '\n',
    'public/robots.txt': 'User-agent: *\n',
    'src/api/item.ts': 'export function GET() { return { ok: true }; }\n',
  };
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  writeFileSync(join(outside, 'secret.txt'), 'outside public/\n');
  symlinkSync(join(outside, 'secret.txt'), join(root, 'public/leak.txt'));
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  if (outside) rmSync(outside, { recursive: true, force: true });
});

async function withDev<T>(publicCacheControl: string | undefined, fn: (base: string) => Promise<T>): Promise<T> {
  const dev = await startStandaloneServer(await buildManifest(root), { port: 0, host: '127.0.0.1', projectRoot: root, publicCacheControl });
  try {
    return await fn(`http://127.0.0.1:${dev.port}`);
  } finally {
    await dev.close();
  }
}

describe('vura dev public/ caching', () => {
  it('revalidates by default, with an ETag and Last-Modified, and answers a match with a 304', async () => {
    await withDev(undefined, async (base) => {
      const res = await fetch(`${base}/robots.txt`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('User-agent: *\n');
      expect(res.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
      const etag = res.headers.get('etag');
      expect(etag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/);
      expect(res.headers.get('last-modified')).toBeTruthy();

      const again = await fetch(`${base}/robots.txt`, { headers: { 'if-none-match': etag! } });
      expect(again.status).toBe(304);
      expect(await again.text()).toBe('');
      expect(again.headers.get('etag')).toBe(etag);
      expect(again.headers.get('x-content-type-options')).toBe('nosniff');
    });
  });

  it('takes static.publicCacheControl', async () => {
    await withDev('public, max-age=3600', async (base) => {
      const res = await fetch(`${base}/robots.txt`);
      await res.arrayBuffer();
      expect(res.headers.get('cache-control')).toBe('public, max-age=3600');
    });
  });

  it('refuses a symlink that points outside public/', async () => {
    await withDev(undefined, async (base) => {
      const res = await fetch(`${base}/leak.txt`);
      expect(await res.text()).not.toContain('outside public/');
      expect(res.status).toBe(404);
    });
  });
});
