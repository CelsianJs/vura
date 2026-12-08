/**
 * `vura dev` sends the production server's default security headers, follows
 * vura.config `security`, and a bad value stops at config load.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildManifest } from '@celsian/vura-core';
import { startStandaloneServer } from '../src/commands/dev.js';
import { loadConfig } from '../src/config-loader.js';

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ type: 'module' }) + '\n',
  'public/robots.txt': 'User-agent: *\n',
  'src/api/item.ts': 'export function GET() { return { ok: true }; }\nexport function POST(_req, reply) { reply.header("x-frame-options", "DENY"); return { ok: true }; }\n',
};

let root: string;

function writeProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'vura-dev-security-'));
  mkdirSync(join(dir, 'node_modules'));
  symlinkSync(fileURLToPath(new URL('../node_modules/what-framework', import.meta.url)), join(dir, 'node_modules/what-framework'), 'junction');
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  return dir;
}

beforeAll(() => { root = writeProject(FILES); });
afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

async function withDev<T>(security: Parameters<typeof startStandaloneServer>[1]['security'], fn: (base: string) => Promise<T>): Promise<T> {
  const dev = await startStandaloneServer(await buildManifest(root), { port: 0, host: '127.0.0.1', projectRoot: root, security });
  try {
    return await fn(`http://127.0.0.1:${dev.port}`);
  } finally {
    await dev.close();
  }
}

describe('vura dev security headers', () => {
  it('sends the defaults on a public file, an API route and a 404, and keeps a route-set header', async () => {
    await withDev(undefined, async (base) => {
      for (const path of ['/robots.txt', '/api/item', '/no-such-page', '/api/nope']) {
        const res = await fetch(`${base}${path}`);
        await res.arrayBuffer();
        expect(res.headers.get('x-content-type-options'), path).toBe('nosniff');
        expect(res.headers.get('referrer-policy'), path).toBe('strict-origin-when-cross-origin');
        expect(res.headers.get('x-frame-options'), path).toBe('SAMEORIGIN');
      }
      const framed = await fetch(`${base}/api/item`, { method: 'POST' });
      expect(framed.headers.get('x-frame-options')).toBe('DENY');
    });
  });

  it('follows vura.config security', async () => {
    await withDev({ headers: { 'referrer-policy': false, 'x-frame-options': 'DENY' } }, async (base) => {
      const res = await fetch(`${base}/robots.txt`);
      expect(res.headers.get('referrer-policy')).toBeNull();
      expect(res.headers.get('x-frame-options')).toBe('DENY');
    });
    await withDev({ headers: false }, async (base) => {
      const res = await fetch(`${base}/api/item`);
      expect(res.headers.get('x-content-type-options')).toBeNull();
    });
  });

  it('rejects an invalid value when the config loads', async () => {
    const dir = writeProject({ 'package.json': FILES['package.json']!, 'vura.config.js': `export default { security: { headers: { 'x-frame-options': true } } };\n` });
    try {
      await expect(loadConfig(dir)).rejects.toThrow(/vura\.config\.js security\.headers\["x-frame-options"\] must be a non-empty single-line string/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
