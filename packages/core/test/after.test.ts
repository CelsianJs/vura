import { build } from 'esbuild';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { after, waitUntil } from '../src/after.js';
import { serverlessRuntimeShimPlugin } from '../src/adapter-pages.js';
import { generateFunctionEntry } from '../src/build.js';
import { isDraftMode } from '../src/draft.js';
import type { VuraReply, VuraRequest } from '../src/handler.js';
import { createHookRegistry, executeWithHooks } from '../src/hooks.js';
import type { ApiRoute } from '../src/manifest.js';
import { createApiApp } from '../src/runtime/api-app.js';
import { CORE_PACKAGE_DIR } from '../src/runtime-shim.js';

const route: ApiRoute = {
  urlPattern: '/api/test/:id', methods: ['GET'], kind: 'serverless', filePath: 'src/api/test/[id].ts', config: {},
};

function gate() {
  let open!: () => void;
  const done = new Promise<void>(resolve => { open = resolve; });
  return { done, open };
}

afterEach(() => vi.restoreAllMocks());

describe('API request completion', () => {
  it('isolates overlapping Node requests and runs without an onResponse hook', async () => {
    const hold = gate();
    const started = gate();
    const seen: string[] = [];
    const app = createApiApp({ routes: [{ ...route, module: {
      async GET(req: VuraRequest) {
        const id = req.params.id;
        after(req, () => seen.push(id));
        if (id === 'one') {
          started.open();
          await hold.done;
        }
        return { id };
      },
    } }] });
    const first = app.handle(new Request('https://site.test/api/test/one'));
    await started.done;
    const second = await app.handle(new Request('https://site.test/api/test/two'));
    expect(await second.json()).toEqual({ id: 'two' });
    expect(seen).toEqual(['two']);
    hold.open();
    expect(await (await first).json()).toEqual({ id: 'one' });
    expect(seen).toEqual(['two', 'one']);
  });

  it('runs on errors exactly once, even on a router rejection before onRequest', async () => {
    const seen: string[] = [];
    const app = createApiApp({
      routes: [{ ...route, module: { GET() { throw new Error('handler failed'); } } }],
      globalHooks: {
        onRequest: [req => after(req, () => seen.push('request'))],
        onError: [(_err, req) => after(req, () => seen.push('error'))],
        onResponse: [req => {
          seen.push('response');
          after(req, () => seen.push('end'));
        }],
      },
    });
    expect((await app.handle(new Request('https://site.test/api/test/one'))).status).toBe(500);
    expect(seen).toEqual(['response', 'request', 'error', 'end']);
    seen.length = 0;
    expect((await app.handle(new Request('https://site.test/api/test/%zz'))).status).toBe(400);
    expect(seen).toEqual(['response', 'error', 'end']);
  });

  it('observes early rejections, reports every failure and still awaits other work', async () => {
    const req = {} as VuraRequest;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const started = gate();
    const pending = gate();
    const done = vi.fn();
    const response = executeWithHooks(createHookRegistry(), req, {} as VuraReply, async () => {
      waitUntil(req, Promise.reject(new Error('immediate')));
      await new Promise(resolve => setTimeout(resolve, 0));
      after(req, () => { throw new Error('sync'); });
      after(req, async () => { throw new Error('async'); });
      after(req, () => { started.open(); return pending.done; });
      return 'ok';
    }).then(done);
    await started.done;
    expect(done).not.toHaveBeenCalled();
    pending.open();
    await response;
    expect(done).toHaveBeenCalledWith({ result: 'ok', statusCode: 200, hadError: false });
    expect(errors.mock.calls.map(([, error]) => error.message)).toEqual(['immediate', 'sync', 'async']);
    expect(() => after(req, done)).toThrow(/active API request/);
    expect(() => waitUntil({} as VuraRequest, Promise.resolve())).toThrow(/active API request/);
  });
});

function dataUrl(code: string): string {
  return 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
}

// Exercise the same separately bundled API route, global hooks and generated
// entry as a deploy. A module-local symbol or a missing neutral export breaks it.
async function bundle(code: string) {
  const result = await build({
    stdin: { contents: code }, bundle: true, format: 'esm', platform: 'neutral', write: false,
    plugins: [serverlessRuntimeShimPlugin(CORE_PACKAGE_DIR, 'test')],
  });
  return dataUrl(result.outputFiles[0].text);
}

async function worker() {
  const hooks = await bundle([
    "import { after } from '@celsian/vura-core';",
    "export function onRequest(req) { after(req, () => req.seen.push('hook')); }",
    "export function onResponse(req) { req.seen.push('response'); }",
  ].join('\n'));
  const handler = await bundle([
    "import { after, waitUntil, enableDraft } from '@celsian/vura-core';",
    'export function GET(req) {',
    "  after(req, () => req.seen.push('route'));",
    "  waitUntil(req, req.pending.then(() => req.seen.push('done')));",
    "  return enableDraft({ secret: 'worker-secret-'.repeat(3) }, '/story');",
    '}',
  ].join('\n'));
  const source = generateFunctionEntry(route, '/project', 'src/api/_hooks.ts')
    .replace("from './route.js';", "from '" + handler + "';")
    .replace("from './hooks.js';", "from '" + hooks + "';");
  return (await import(/* @vite-ignore */ dataUrl(source))).default;
}

describe('generated Worker API', () => {
  it('hands one completion promise to the bound execution context and returns a usable draft redirect', async () => {
    const fn = await worker();
    const pending = gate();
    const req = Object.assign(new Request('https://site.test/api/test/one'), { seen: [], pending: pending.done });
    const ctx = {
      work: [] as Promise<unknown>[],
      waitUntil(job: Promise<unknown>) { this.work.push(job); },
    };
    const response: Response = await fn.fetch(req, {}, ctx);
    expect(ctx.work).toHaveLength(1);
    expect(req.seen).toEqual(['response', 'hook', 'route']);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/story');
    const cookie = response.headers.get('set-cookie')!.split(';')[0];
    expect(isDraftMode({ headers: { cookie } }, { secret: 'worker-secret-'.repeat(3) })).toBe(true);
    pending.open();
    await ctx.work[0];
    expect(req.seen).toEqual(['response', 'hook', 'route', 'done']);
  });

  it.each([false, true])('awaits work if waitUntil is absent or throws (throws: %s)', async throws => {
    const fn = await worker();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pending = gate();
    const req = Object.assign(new Request('https://site.test/api/test/one'), { seen: [], pending: pending.done });
    const ctx = throws ? { waitUntil() { throw new Error('context closed'); } } : undefined;
    const done = vi.fn();
    const result = fn.fetch(req, {}, ctx).then(done);
    await vi.waitFor(() => expect(req.seen).toContain('route'));
    expect(done).not.toHaveBeenCalled();
    pending.open();
    await result;
    expect(req.seen).toEqual(['response', 'hook', 'route', 'done']);
    expect(errors).toHaveBeenCalledTimes(throws ? 1 : 0);
  });
});
