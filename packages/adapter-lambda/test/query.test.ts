/**
 * A repeated query key reaches a Lambda API route as an array, as on the Node
 * server. API Gateway joins repeated values with commas in
 * `queryStringParameters`, so the handler reads `rawQueryString` instead.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { lambdaAdapter } from '../src/index.js';

describe('query in the emitted Lambda handler', () => {
  it('hands the route every value of a repeated key', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vura-lambda-query-'));
    try {
      mkdirSync(join(root, 'src', 'api'), { recursive: true });
      writeFileSync(join(root, 'src', 'api', 'echo.ts'), 'export function GET(req: any, reply: any) { reply.json({ query: req.query }); }\n');
      const outDir = join(root, 'dist');
      await lambdaAdapter().buildEnd({
        serverEntry: join(outDir, 'server', 'entry.js'),
        clientDir: join(outDir, 'client'),
        manifest: { api: [{ filePath: 'src/api/echo.ts', urlPattern: '/api/echo', methods: ['GET'], kind: 'serverless', config: {} }], pages: [], layouts: [], timestamp: new Date().toISOString() },
        projectRoot: root,
        outDir,
      });
      const entryPath = join(outDir, 'lambda', 'api_echo_get', 'index.js');
      const event = JSON.stringify({
        version: '2.0', rawPath: '/api/echo', rawQueryString: 'tag=a&tag=b&page=2',
        queryStringParameters: { tag: 'a,b', page: '2' },
        headers: { host: 'x' }, isBase64Encoded: false,
        requestContext: { domainName: 'x', http: { method: 'GET', path: '/api/echo' } },
      });
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
const mod = await import(${JSON.stringify(pathToFileURL(entryPath).href)});
const result = await mod.handler(${event}, {});
console.log(JSON.stringify({ status: result.statusCode, body: JSON.parse(result.body) }));
`], { encoding: 'utf8' });
      expect(JSON.parse(out)).toEqual({ status: 200, body: { query: { tag: ['a', 'b'], page: '2' } } });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
