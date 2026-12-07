/**
 * The emitted Lambda handler runs its hooks through core's HOOK_HELPERS_SOURCE,
 * the one source core's `dist/functions/` entry and the Cloudflare worker also
 * interpolate. Core and the Cloudflare adapter carry the matching test.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { HOOK_HELPERS_SOURCE } from '@celsian/vura-core';
import { lambdaAdapter } from '../src/index.js';

const HELPERS = ['normalizeHooks', 'mergeHooks', 'runHooks', 'runOnError', 'runOnResponse'];

describe('hook helpers in the emitted Lambda handler', () => {
  it('come from HOOK_HELPERS_SOURCE and run onError hooks global first, handing a thrown error on', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vura-lambda-hookhelpers-'));
    try {
      mkdirSync(join(root, 'src', 'api'), { recursive: true });
      writeFileSync(join(root, 'src', 'api', '_hooks.ts'), `
export const onError = [
  (err: Error) => { (globalThis as any).__order.push('global-1:' + err.message); throw new Error('replaced'); },
  (err: Error) => { (globalThis as any).__order.push('global-2:' + err.message); },
];
`);
      writeFileSync(join(root, 'src', 'api', 'item.ts'), `
export function onError(err: Error, _req: any, reply: any) {
  (globalThis as any).__order.push('route:' + err.message);
  reply.status(503).json({ error: err.message });
}
export function GET() { throw new Error('boom'); }
`);
      const outDir = join(root, 'dist');
      await lambdaAdapter().buildEnd({
        serverEntry: join(outDir, 'server', 'entry.js'),
        clientDir: join(outDir, 'client'),
        manifest: { api: [{ filePath: 'src/api/item.ts', urlPattern: '/api/item', methods: ['GET'], kind: 'serverless', config: {} }], pages: [], layouts: [], timestamp: new Date().toISOString() },
        projectRoot: root,
        outDir,
      });
      const entryPath = join(outDir, 'lambda', 'api_item_get', 'index.js');

      const entry = readFileSync(entryPath, 'utf8');
      expect(entry.split(HOOK_HELPERS_SOURCE)).toHaveLength(2);
      const rest = entry.replace(HOOK_HELPERS_SOURCE, '');
      for (const name of HELPERS) expect(rest, name).not.toMatch(new RegExp(`function ${name}\\(`));

      const event = JSON.stringify({ version: '2.0', rawPath: '/api/item', rawQueryString: '', headers: { host: 'x' }, isBase64Encoded: false, requestContext: { domainName: 'x', http: { method: 'GET', path: '/api/item' } } });
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
globalThis.__order = [];
const mod = await import(${JSON.stringify(pathToFileURL(entryPath).href)});
const result = await mod.handler(${event}, {});
console.log(JSON.stringify({ status: result.statusCode, body: JSON.parse(result.body), order: globalThis.__order }));
`], { encoding: 'utf8' });
      expect(JSON.parse(out)).toEqual({
        status: 503,
        body: { error: 'replaced' },
        order: ['global-1:boom', 'global-2:replaced', 'route:replaced'],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
