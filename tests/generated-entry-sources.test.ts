/**
 * The three generated API entries that cannot import core (`dist/functions/`,
 * the Lambda handler and the Cloudflare Worker) run a request through core's
 * RUN_API_REQUEST_SOURCE, and the two that build req.headers as a plain object
 * add `.get`/`.has` with HEADER_ACCESSORS_SOURCE. The Worker and the Lambda
 * pages function answer a page miss with core's NOT_FOUND_HTML. One copy each,
 * so the targets cannot drift apart. The per-target behaviour is pinned end to
 * end in hook-answer-before-validation.test.ts and the adapters' global-hooks
 * tests; this file runs the sources themselves.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { HEADER_ACCESSORS_SOURCE, HOOK_HELPERS_SOURCE, RUN_API_REQUEST_SOURCE } from '../packages/core/src/hooks.js';
import { VALIDATE_REQUEST_SOURCE } from '../packages/core/src/validation.js';
import { NOT_FOUND_HTML } from '../packages/core/src/runtime/pages.js';
import { generateFunctionEntry } from '../packages/core/src/build.js';
import { generateWorkerEntry } from '../packages/adapter-cloudflare/src/index.js';
import { lambdaAdapter } from '../packages/adapter-lambda/src/index.js';
import type { ApiRoute } from '../packages/core/src/manifest.js';

const route: ApiRoute = { filePath: 'src/api/item.ts', urlPattern: '/api/item', methods: ['POST'], kind: 'serverless', config: {} };

/** The Lambda API handler, and the pages function a public/ file makes it emit. */
async function lambdaEntries(): Promise<{ api: string; pages: string }> {
  const root = mkdtempSync(join(tmpdir(), 'vura-entry-sources-'));
  try {
    mkdirSync(join(root, 'src', 'api'), { recursive: true });
    writeFileSync(join(root, route.filePath), 'export function POST() { return { ok: true }; }');
    const outDir = join(root, 'dist');
    mkdirSync(join(outDir, 'public'), { recursive: true });
    writeFileSync(join(outDir, 'public', 'robots.txt'), 'User-agent: *');
    await lambdaAdapter().buildEnd({
      serverEntry: join(outDir, 'server', 'entry.js'),
      clientDir: join(outDir, 'client'),
      manifest: { api: [route], pages: [], layouts: [], timestamp: new Date().toISOString() },
      projectRoot: root,
      outDir,
    });
    return {
      api: readFileSync(join(outDir, 'lambda', 'api_item_post', 'index.js'), 'utf8'),
      pages: readFileSync(join(outDir, 'lambda', '__pages', 'index.js'), 'utf8'),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

type Outcome = { result: unknown; statusCode: number; body: string | null; headers: Record<string, string> };
type Hooks = { onRequest?: unknown; onError?: unknown; onResponse?: unknown };
type RunApiRequest = (
  req: Record<string, unknown>,
  handler: (req: unknown, reply: Record<string, (...args: unknown[]) => unknown>) => unknown,
  hooks: unknown,
  schema: unknown,
  rejection: { statusCode: number; body: string } | null,
) => Promise<Outcome>;

const { runApiRequest, normalizeHooks } = new Function(
  `${VALIDATE_REQUEST_SOURCE}\n${HOOK_HELPERS_SOURCE}\n${RUN_API_REQUEST_SOURCE}\nreturn { runApiRequest, normalizeHooks };`,
)() as { runApiRequest: RunApiRequest; normalizeHooks: (hooks: Hooks) => unknown };

const withHeaderAccessors = new Function(`${HEADER_ACCESSORS_SOURCE}\nreturn withHeaderAccessors;`)() as (
  headers: Record<string, string>,
) => Record<string, string> & { get(name: string): string | null; has(name: string): boolean };

/** Wants a numeric `n` in the body, the shape a Zod schema answers. */
const numericBody = {
  body: {
    safeParse: (data: { n?: unknown }) =>
      typeof data?.n === 'number'
        ? { success: true, data }
        : { success: false, error: { issues: [{ path: ['n'], message: 'Expected a number' }] } },
  },
};

describe('one copy per generated entry', () => {
  it('holds each shared source once: the request pipeline everywhere, header accessors and the page 404 where they are used', async () => {
    const lambda = await lambdaEntries();
    const entries = {
      functions: generateFunctionEntry(route, '/project'),
      cloudflare: generateWorkerEntry([route], '/project', '/project/dist/cloudflare', [], null, false, true),
      lambda: lambda.api,
    };
    for (const [target, entry] of Object.entries(entries)) {
      expect(entry.split(RUN_API_REQUEST_SOURCE), target).toHaveLength(2);
      expect(entry.match(/function runApiRequest\(/g), target).toHaveLength(1);
      expect(entry.match(/const reply = \{/g), target).toHaveLength(1);
    }
    for (const target of ['cloudflare', 'lambda'] as const) {
      expect(entries[target].split(HEADER_ACCESSORS_SOURCE), target).toHaveLength(2);
      expect(entries[target].match(/function withHeaderAccessors\(/g), target).toHaveLength(1);
    }
    // The page 404 is core's, byte for byte, in the Worker and the Lambda pages function.
    for (const [target, entry] of [['cloudflare', entries.cloudflare], ['lambda pages', lambda.pages]]) {
      const declared = entry.match(/^const NOT_FOUND_HTML = (.*);$/gm);
      expect(declared, target).toHaveLength(1);
      expect(JSON.parse(declared![0].replace(/^const NOT_FOUND_HTML = |;$/g, '')), target).toBe(NOT_FOUND_HTML);
      expect(entry.split('<h1>404').length - 1, target).toBe(1);
    }
  });
});

describe('HEADER_ACCESSORS_SOURCE', () => {
  it('answers get and has by any case, and leaves keys and JSON as they were', () => {
    const headers = withHeaderAccessors({ authorization: 'Bearer ok', 'x-thing': '1' });
    expect(headers.get('Authorization')).toBe('Bearer ok');
    expect(headers.get('x-nope')).toBeNull();
    expect(headers.has('X-THING')).toBe(true);
    expect(headers.has('x-nope')).toBe(false);
    expect(Object.keys(headers)).toEqual(['authorization', 'x-thing']);
    expect(JSON.parse(JSON.stringify(headers))).toEqual({ authorization: 'Bearer ok', 'x-thing': '1' });
  });
});

describe('RUN_API_REQUEST_SOURCE', () => {
  it('ends the request at a hook that answers: no validation, no handler, and onResponse sees the 401', async () => {
    const handler = vi.fn();
    const seen: unknown[] = [];
    const hooks = normalizeHooks({
      onRequest: (_req: unknown, reply: { status(code: number): { json(data: unknown): unknown } }) => reply.status(401).json({ error: 'Unauthorized' }),
      onResponse: (_req: unknown, _reply: unknown, info: { statusCode: number; hadError: boolean }) => { seen.push([info.statusCode, info.hadError]); },
    });
    const outcome = await runApiRequest({ parsedBody: { n: 'x' } }, handler, hooks, numericBody, null);
    expect(handler).not.toHaveBeenCalled();
    expect([outcome.statusCode, outcome.body]).toEqual([401, '{"error":"Unauthorized"}']);
    expect(seen).toEqual([[401, false]]);
  });

  it('checks the schema after the hooks and before the handler', async () => {
    const handler = vi.fn(() => ({ ok: true }));
    const hooks = normalizeHooks({});
    const invalid = await runApiRequest({ parsedBody: { n: 'x' } }, handler, hooks, numericBody, null);
    expect(handler).not.toHaveBeenCalled();
    expect(invalid.statusCode).toBe(400);
    expect(JSON.parse(invalid.body!)).toMatchObject({ code: 'VALIDATION_FAILED', issues: [{ path: ['n'] }] });
    const valid = await runApiRequest({ parsedBody: { n: 1 } }, handler, hooks, numericBody, null);
    expect([valid.statusCode, valid.body, valid.result]).toEqual([200, null, { ok: true }]);
  });

  it('answers a router rejection before any hook, and onResponse still sees it', async () => {
    const onRequest = vi.fn();
    const seen: number[] = [];
    const hooks = normalizeHooks({ onRequest, onResponse: (_req: unknown, _reply: unknown, info: { statusCode: number }) => { seen.push(info.statusCode); } });
    const outcome = await runApiRequest({}, vi.fn(), hooks, null, { statusCode: 400, body: '{"code":"MALFORMED_URI"}' });
    expect(onRequest).not.toHaveBeenCalled();
    expect([outcome.statusCode, outcome.body]).toEqual([400, '{"code":"MALFORMED_URI"}']);
    expect(seen).toEqual([400]);
  });

  it('lets only a Vura-branded error choose its status, and hides any other error behind a 500', async () => {
    const hooks = normalizeHooks({});
    const leaky = Object.assign(new Error('postgres://user:secret@db'), { statusCode: 418 });
    const plain = await runApiRequest({}, () => { throw leaky; }, hooks, null, null);
    expect([plain.statusCode, plain.body]).toEqual([500, '{"error":"Internal Server Error"}']);
    const branded = Object.assign(new Error('Gone'), { statusCode: 410, [Symbol.for('vura.http-error')]: true });
    const http = await runApiRequest({}, () => { throw branded; }, hooks, null, null);
    expect([http.statusCode, http.body]).toEqual([410, '{"error":"Gone"}']);
  });

  it('reads reply.headers after the hooks, so a hook that replaces the record is answered with it', async () => {
    const hooks = normalizeHooks({
      onRequest: (_req: unknown, reply: { headers: Record<string, string> }) => { reply.headers = { ...reply.headers, 'set-cookie': 's=1' }; },
    });
    const outcome = await runApiRequest({}, (_req, reply) => reply.redirect('/next'), hooks, null, null);
    expect(outcome.statusCode).toBe(302);
    expect(outcome.headers).toMatchObject({ 'set-cookie': 's=1' });
  });
});
