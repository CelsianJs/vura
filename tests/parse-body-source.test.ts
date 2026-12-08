/**
 * The three generated API entries that cannot import core (`dist/functions/`,
 * the Lambda handler and the Cloudflare worker) parse a request body with
 * core's PARSE_BODY_SOURCE, one copy, so the three cannot drift apart.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PARSE_BODY_SOURCE } from '../packages/core/src/body-parser.js';
import { generateFunctionEntry } from '../packages/core/src/build.js';
import { generateWorkerEntry } from '../packages/adapter-cloudflare/src/index.js';
import { lambdaAdapter } from '../packages/adapter-lambda/src/index.js';
import type { ApiRoute } from '../packages/core/src/manifest.js';

const route: ApiRoute = { filePath: 'src/api/item.ts', urlPattern: '/api/item', methods: ['POST'], kind: 'serverless', config: {} };

async function lambdaEntry(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'vura-parse-body-'));
  try {
    mkdirSync(join(root, 'src', 'api'), { recursive: true });
    writeFileSync(join(root, route.filePath), 'export function POST(req: { body: unknown }) { return { body: req.body }; }');
    const outDir = join(root, 'dist');
    await lambdaAdapter().buildEnd({
      serverEntry: join(outDir, 'server', 'entry.js'),
      clientDir: join(outDir, 'client'),
      manifest: { api: [route], pages: [], layouts: [], timestamp: new Date().toISOString() },
      projectRoot: root,
      outDir,
    });
    return readFileSync(join(outDir, 'lambda', 'api_item_post', 'index.js'), 'utf8');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('PARSE_BODY_SOURCE', () => {
  it('is the only parseBody in each generated entry', async () => {
    const entries = {
      functions: generateFunctionEntry(route, '/project'),
      cloudflare: generateWorkerEntry([route], '/project', '/project/dist/cloudflare'),
      lambda: await lambdaEntry(),
    };
    for (const [target, entry] of Object.entries(entries)) {
      expect(entry.split(PARSE_BODY_SOURCE), target).toHaveLength(2);
      expect(entry.match(/function parseBody\(/g), target).toHaveLength(1);
    }
  });

  it('parses JSON, forms and text, and answers null without a body or for malformed JSON', async () => {
    const parseBody = new Function(`${PARSE_BODY_SOURCE}\nreturn parseBody;`)() as (request: Request) => Promise<unknown>;
    const post = (body: string, contentType: string) =>
      parseBody(new Request('https://x.test/', { method: 'POST', body, headers: { 'content-type': contentType } }));
    expect(await post('{"a":1}', 'application/json; charset=utf-8')).toEqual({ a: 1 });
    expect(await post('{"a":', 'application/json')).toBeNull();
    expect(await post('a=1&b=two', 'application/x-www-form-urlencoded')).toEqual({ a: '1', b: 'two' });
    expect(await post('plain', 'text/plain')).toBe('plain');
    expect(await parseBody(new Request('https://x.test/'))).toBeNull();
  });
});
