/**
 * The default security headers in an AWS Lambda artifact: on an API
 * function's every result, and on the pages function's files, pages and 404s.
 */

import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { createLambdaHandler, lambdaAdapter } from '../src/index.js';
import type { AdapterBuildContext, ApiRoute, SecurityConfig } from '@celsian/vura-core';

function runModuleJson(entryPath: string, body: string): any {
  const source = `const mod = await import(${JSON.stringify(pathToFileURL(entryPath).href)});
${body}`;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8' }));
}

function event(method: string, path: string): string {
  return JSON.stringify({
    version: '2.0', routeKey: `${method} ${path}`, rawPath: path, rawQueryString: '',
    headers: { host: 'example.com' }, isBase64Encoded: false,
    requestContext: { domainName: 'example.com', http: { method, path } },
  });
}

const route: ApiRoute = { filePath: 'src/api/item.ts', urlPattern: '/api/item', methods: ['GET', 'POST'], kind: 'serverless', config: {} };

async function buildLambda(security?: SecurityConfig) {
  const root = mkdtempSync(join(tmpdir(), 'vura-lambda-security-'));
  mkdirSync(join(root, 'src', 'api'), { recursive: true });
  writeFileSync(join(root, 'src', 'api', 'item.ts'), `
export function GET(_req: any, reply: any) { return reply.json({ ok: true }); }
export function POST(_req: any, reply: any) { reply.header('X-Frame-Options', 'DENY'); return reply.json({ ok: true }); }
`);
  const outDir = join(root, 'dist');
  mkdirSync(join(outDir, 'public'), { recursive: true });
  writeFileSync(join(outDir, 'public', 'robots.txt'), 'User-agent: *\n');
  const ctx: AdapterBuildContext = {
    serverEntry: join(outDir, 'server', 'entry.js'),
    clientDir: join(outDir, 'client'),
    manifest: { api: [route], pages: [], layouts: [], timestamp: new Date().toISOString() },
    projectRoot: root,
    outDir,
    security,
  };
  await lambdaAdapter().buildEnd(ctx);
  return { root, lambdaDir: join(outDir, 'lambda') };
}

const DEFAULTS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'SAMEORIGIN',
};

describe('lambdaAdapter security headers', () => {
  it('adds the defaults to API results and keeps a route-set header', async () => {
    const { root, lambdaDir } = await buildLambda();
    try {
      const out = runModuleJson(join(lambdaDir, 'api_item_get', 'index.js'), `
console.log(JSON.stringify(await mod.handler(${event('GET', '/api/item')}, {})));
`);
      expect(out.statusCode).toBe(200);
      expect(out.headers).toMatchObject(DEFAULTS);
      const framed = runModuleJson(join(lambdaDir, 'api_item_post', 'index.js'), `
console.log(JSON.stringify(await mod.handler(${event('POST', '/api/item')}, {})));
`);
      expect(framed.headers['X-Frame-Options']).toBe('DENY');
      expect(framed.headers['x-frame-options']).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('adds them to the pages function\'s files and 404s', async () => {
    const { root, lambdaDir } = await buildLambda();
    try {
      const out = runModuleJson(join(lambdaDir, '__pages', 'index.js'), `
const file = await mod.handler(${event('GET', '/robots.txt')});
const missing = await mod.handler(${event('GET', '/nope')});
const apiMissing = await mod.handler(${event('GET', '/api/nope')});
console.log(JSON.stringify({ file, missing, apiMissing }));
`);
      expect(out.file.statusCode).toBe(200);
      for (const key of ['file', 'missing', 'apiMissing']) expect(out[key].headers, key).toMatchObject(DEFAULTS);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('follows vura.config security', async () => {
    const { root, lambdaDir } = await buildLambda({ headers: false });
    try {
      const out = runModuleJson(join(lambdaDir, 'api_item_get', 'index.js'), `
console.log(JSON.stringify(await mod.handler(${event('GET', '/api/item')}, {})));
`);
      for (const name of Object.keys(DEFAULTS)) expect(out.headers[name]).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('createLambdaHandler security headers', () => {
  const event = {
    version: '2.0',
    routeKey: 'GET /hello',
    rawPath: '/hello',
    rawQueryString: '',
    headers: { host: 'example.com' },
    isBase64Encoded: false,
    requestContext: {
      accountId: '1', apiId: 'a', domainName: 'example.com', domainPrefix: 'a',
      http: { method: 'GET', path: '/hello', protocol: 'HTTP/1.1', sourceIp: '127.0.0.1', userAgent: 't' },
      requestId: 'r', routeKey: 'GET /hello', stage: 'prod', time: '', timeEpoch: 0,
    },
  } as any;
  const context = {} as any;
  const lower = (headers: Record<string, string> | undefined) =>
    Object.fromEntries(Object.entries(headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));

  it("adds the defaults to the app's response, and keeps a header the app set", async () => {
    const plain = await createLambdaHandler({ handle: () => new Response('hi') })(event, context);
    expect(lower(plain.headers)).toMatchObject({
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'x-frame-options': 'SAMEORIGIN',
    });
    const framed = await createLambdaHandler({
      handle: () => new Response('hi', { headers: { 'X-Frame-Options': 'DENY' } }),
    })(event, context);
    expect(lower(framed.headers)['x-frame-options']).toBe('DENY');
  });

  it('follows options.security, and refuses a bad value when created', async () => {
    const off = await createLambdaHandler({ handle: () => new Response('hi') }, { security: { headers: false } })(event, context);
    expect(lower(off.headers)['x-frame-options']).toBeUndefined();
    expect(() => createLambdaHandler({ handle: () => new Response('hi') }, { security: { headers: 'no' as any } }))
      .toThrow(/createLambdaHandler security\.headers/);
  });
});
