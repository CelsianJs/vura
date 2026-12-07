/** A repeated query key reaches a Cloudflare API route as an array, as on the Node server. */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { cloudflareAdapter } from '../src/index.js';

describe('query in the emitted worker', () => {
  it('hands the route every value of a repeated key', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vura-cf-query-'));
    try {
      mkdirSync(join(root, 'src', 'api'), { recursive: true });
      writeFileSync(join(root, 'src', 'api', 'echo.ts'), 'export function GET(req: any, reply: any) { reply.json({ query: req.query }); }\n');
      const outDir = join(root, 'dist');
      await cloudflareAdapter({ name: 'test-worker', compatibilityDate: '2026-05-10' }).buildEnd({
        serverEntry: join(outDir, 'server', 'entry.js'),
        clientDir: join(outDir, 'client'),
        manifest: { api: [{ filePath: 'src/api/echo.ts', urlPattern: '/api/echo', methods: ['GET'], kind: 'serverless', config: {} }], pages: [], layouts: [], timestamp: new Date().toISOString() },
        projectRoot: root,
        outDir,
      });
      const entryPath = join(outDir, 'cloudflare', 'entry.js');
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
const mod = await import(${JSON.stringify(pathToFileURL(entryPath).href)});
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };
const response = await mod.default.fetch(new Request('https://example.com/api/echo?tag=a&tag=b&page=2'), {}, ctx);
console.log(JSON.stringify({ status: response.status, body: await response.json() }));
`], { encoding: 'utf8' });
      expect(JSON.parse(out)).toEqual({ status: 200, body: { query: { tag: ['a', 'b'], page: '2' } } });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
