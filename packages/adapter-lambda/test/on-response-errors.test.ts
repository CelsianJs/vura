/**
 * An onResponse hook that throws is reported on stderr, not dropped, and the
 * hooks after it still run, in an emitted Lambda handler.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { lambdaAdapter } from '../src/index.js';

describe('lambdaAdapter onResponse errors', () => {
  it('reports a throwing onResponse hook and runs the next one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vura-lambda-onresponse-'));
    try {
      mkdirSync(join(root, 'src', 'api'), { recursive: true });
      writeFileSync(join(root, 'src', 'api', 'item.ts'), `
export const onResponse = [
  function failingAudit() { throw new Error('audit sink down'); },
  (_req: any, _reply: any, info: any) => { (globalThis as any).__afterFailing = info.statusCode; },
];
export function GET(_req: any, reply: any) { return reply.json({ ok: true }); }
`);
      const outDir = join(root, 'dist');
      await lambdaAdapter().buildEnd({
        serverEntry: join(outDir, 'server', 'entry.js'),
        clientDir: join(outDir, 'client'),
        manifest: { api: [{ filePath: 'src/api/item.ts', urlPattern: '/api/item', methods: ['GET'], kind: 'serverless', config: {} }], pages: [], layouts: [], timestamp: new Date().toISOString() },
        projectRoot: root,
        outDir,
      });
      const entry = pathToFileURL(join(outDir, 'lambda', 'api_item_get', 'index.js')).href;
      const event = JSON.stringify({ version: '2.0', rawPath: '/api/item', rawQueryString: '', headers: { host: 'x' }, isBase64Encoded: false, requestContext: { domainName: 'x', http: { method: 'GET', path: '/api/item' } } });
      const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
const mod = await import(${JSON.stringify(entry)});
const result = await mod.handler(${event}, {});
console.log(JSON.stringify({ status: result.statusCode, after: globalThis.__afterFailing ?? null }));
`], { encoding: 'utf8' });
      expect(JSON.parse(run.stdout)).toEqual({ status: 200, after: 200 });
      expect(run.stderr).toContain('[vura] onResponse hook error');
      expect(run.stderr).toContain('audit sink down');
      expect(run.stderr).toContain('failingAudit');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
