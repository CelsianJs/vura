/**
 * One page has many addresses: `/admin` is also `/%61dmin`. Whatever a file, a
 * page or a route is found by, the middleware that names it must run first.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { request } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMiddlewareRunner, respondWithMiddleware, type MiddlewareContext, type MiddlewareModule } from '../src/runtime/middleware.js';
import { startVuraServer, type VuraServer } from '../src/runtime/server.js';
import type { RuntimePage } from '../src/runtime/pages.js';

const guard = (matcher?: string | string[]): MiddlewareModule => ({ ...(matcher ? { config: { matcher } } : {}), default: () => new Response('guarded', { status: 403 }) });
const page = (urlPattern: string, config = {}): RuntimePage => ({
  filePath: `${urlPattern}.tsx`, urlPattern, mode: 'server', config: { mode: 'server', ...config },
  module: { default: ({ params }: { params: unknown }) => `page ${JSON.stringify(params)}` },
}) as unknown as RuntimePage;
const api = (urlPattern: string) => ({
  filePath: `${urlPattern}.ts`, urlPattern, kind: 'serverless' as const, methods: ['GET'], config: {},
  module: { GET: (req: { params: unknown }, reply: { json(body: unknown): unknown }) => reply.json(req.params) },
}) as unknown as Parameters<typeof startVuraServer>[0]['apiRoutes'][number];

let root: string;
const servers: VuraServer[] = [];
async function serve(middleware?: MiddlewareModule) {
  const server = await startVuraServer({
    port: 0, host: '127.0.0.1', installSignalHandlers: false, middleware, staticDirs: [join(root, 'public'), join(root, 'static')],
    pages: [page('/docs/:slug'), page('/files/*rest'), page('/live/:slug', { streaming: true }), page('/über/live')],
    apiRoutes: [api('/api/users/:id'), api('/api/files/*rest')],
  });
  servers.push(server);
  return (path: string) => new Promise<{ status: number; body: string; location?: string }>((resolve, reject) => {
    request({ port: server.port, host: '127.0.0.1', path }, (res) => {
      let body = '';
      res.on('data', (part) => { body += part; }).on('end', () => resolve({ status: res.statusCode!, body, location: res.headers.location }));
    }).on('error', reject).end();
  });
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'vura-middleware-paths-'));
  for (const [file, text] of [['public/secret/plan.txt', 'plan'], ['static/admin/index.html', 'admin'], ['static/admin/index.html.br', 'br'], ['static/über/index.html', 'über'], ['public/back\\slash.txt', 'back'], ['static/c++/index.html', 'c++']]) {
    mkdirSync(join(root, file!, '..'), { recursive: true });
    writeFileSync(join(root, file!), text!);
  }
});
afterAll(async () => {
  await Promise.all(servers.map((server) => server.close()));
  rmSync(root, { recursive: true, force: true });
});

const FILES = ['/admin', '/admin/', '/%61dmin', '/%61dmin/', '/%2Fadmin', '/.%2Fadmin', '/x%2F..%2Fadmin', '/x/%2e%2e%2fadmin', '/admin%2f', '/admin/index.html', '/admin/index.html/', '/admin%2Findex.html', '/admin/index.html.br', '/admin//', '/%61dmin//index%2Ehtml'];
const PLAN = ['/secret/plan.txt', '/%73ecret/plan.txt', '/secret//plan.txt', '/secret%2Fplan.txt', '/secret/plan%2Etxt', '/secret/plan.txt/', '/x%5C..%5Csecret%5Cplan.txt'];
const PRIVATE = ['/docs/private', '/docs/%70rivate', '/docs/private/', '/live/%70rivate', '/files/private/a', '/files/%70rivate/a', '/files/private%2Fa', '/files//private/a', '/files/x%2F..%2Fprivate%2fa', '/files/private%2F', '/files//private/a%252F..%252F..'];
const API = ['/api/users/admin', '/api/users/%61dmin', '/api/files/private/a', '/api/files/private%2fa', '/api/files/%70rivate/a'];
const NAMES = ['/%C3%BCber', '/%c3%bcber', '/u%CC%88ber', '/%C3%BCber/', '/%C3%BCber/live', '/%c3%bcber/live', '/%C3%BCber/%6Cive'];

describe('the middleware runs before whatever an address leads to', () => {
  it.each<[string, string | string[] | undefined, string[]]>([
    ['a static page', '/admin', FILES],
    ['a public file', ['/secret/plan.txt'], PLAN],
    ['one value of a page parameter', ['/docs/private', '/live/private', '/files/private/:path*'], PRIVATE],
    ['one value of an API parameter', ['/api/users/admin', '/api/files/private/:path*'], API],
    ['a name with other letters', ['/über', '/über/live'], NAMES],
    ['the same, escaped', ['/%C3%BCber', '/%c3%bcber/live'], NAMES],
    ['the same, in another Unicode form', ['/u\u0308ber', '/u%CC%88ber/live'], NAMES],
    ['a name with a sign', '/c++', ['/c++', '/c%2B%2B', '/c%2b+/']],
    ['a line break, for each kind of pattern', ['/files/private/:path*', '/live/private/*', '/api/files/private/*', '/docs/:slug'], ['%0A', '%0D', '%E2%80%A8', '%E2%80%A9'].flatMap((sign) => [
      `/files/%70rivate/a${sign}`, `/files/private%2Fa${sign}`, `/files/%70rivate/${sign}/b`, `/live/private%2Fa${sign}`, `/api/files/%70rivate/a${sign}/b`, `/docs/a${sign}`,
    ])],
    ['everything', undefined, [...FILES, ...PLAN, ...PRIVATE, ...API, ...NAMES, '/__tasks%2f..%2fadmin', '/__tasks%2f..%2fsecret/plan.txt', '/__vura/%2e%2e%2fsecret/plan.txt', '/__vura/..%2f..%2fsecret%2Fplan.txt', '/__tasks-x']],
    ['an address nobody can decode', '/other', ['/live/%FF', '/docs/%FF', '/api/users/%FF', '/admin%FF', '/100%']],
  ])('%s', async (_title, matcher, addresses) => {
    const [open, guarded] = [await serve(), await serve(guard(matcher))];
    const served = await Promise.all(addresses.map(async (path) => (await open(path)).status));
    // The addresses are worth a guard: without one, most of them give something out.
    expect(served.filter((status) => status === 200).length).toBeGreaterThan(0);
    for (const path of addresses) expect([path, (await guarded(path)).status]).toEqual([path, 403]);
  });

  it('leaves alone what no pattern names', async () => {
    const get = await serve(guard(['/admin', '/docs/private', '/team/:id', '/api/users/admin', '/%', '/x/:path*']));
    for (const path of ['/docs/public', '/docs/private2', '/live/a%2Fprivate', '/files/admin', '/files/team/1/2', '/api/users/%61dmi', '/%C3%BCber', '/secret/plan.txt', '/c%2B%2B', '/files/a%2Fb', '/live/a%20b']) {
      expect([path, (await get(path)).status]).toEqual([path, 200]);
    }
    expect((await get('/docs/%2561dmin')).body).toContain('%61dmin');
  });

  it('changes no address of an app without middleware', async () => {
    const get = await serve();
    for (const path of ['/secret%2Fplan.txt', '/secret//plan.txt', '/%61dmin', '/x%2F..%2Fadmin', '/back%5Cslash.txt', '/..%2Fpublic/secret/plan.txt', '/..%2Fstatic/admin']) expect([path, (await get(path)).status]).toEqual([path, 200]);
  });

  it('runs in front of a Worker function the same way', async () => {
    const runner = createMiddlewareRunner(guard('/docs/private'));
    const answer = async (path: string) => (await respondWithMiddleware(runner, new Request(`https://app.test${path}`), () => new Response('page'))).status;
    expect([await answer('/docs/%70rivate'), await answer('/docs/public')]).toEqual([403, 200]);
  });

  // A disk on macOS or Windows finds admin/index.html by either name.
  it.each([['darwin', true], ['win32', true], ['linux', false]])('on %s, /ADMIN is /admin: %s', async (platform, same) => {
    const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...real, value: platform });
    try {
      const runner = createMiddlewareRunner(guard(['/admin', '/office/:path*', '/straße/plan.txt', '/desk/:id', '/\u0390/:id']));
      for (const path of ['/ADMIN', '/o%EF%AC%83ce/a%0A', '/stra%C3%9Fe/%70lan.txt', '/STRASSE/plan.txt', '/stra%E1%BA%9Ee//plan.txt', '/de%C5%BFk/1', '/x%2F..%2Fde%C5%BFk%2F1', '/%CE%AA%CC%81/1']) {
        expect([path, (await runner.run(new Request(`https://app.test${path}`))).response !== undefined]).toEqual([path, same || path === '/stra%C3%9Fe/%70lan.txt']);
      }
      expect((await runner.run(new Request('https://app.test/desks/1'))).response).toBeUndefined();
    } finally {
      Object.defineProperty(process, 'platform', real);
    }
  });
});

describe('a middleware that decides by itself', () => {
  const byPathname = (test: (pathname: string) => boolean): MiddlewareModule => ({ default: (ctx: MiddlewareContext) => (test(ctx.pathname) ? ctx.deny(403) : undefined) });

  it('sees the path without needless escapes, and the request as it came', async () => {
    const seen = vi.fn();
    const runner = createMiddlewareRunner({ default: (ctx) => seen(ctx.pathname, ctx.url.pathname) });
    const sees = async (path: string) => { await runner.run(new Request(`https://app.test${path}`)); return seen.mock.lastCall; };
    expect(await sees('/%61dmin/%7Eme')).toEqual(['/admin/~me', '/%61dmin/%7Eme']);
    expect(await sees('/%c3%bcber')).toEqual(['/%C3%BCber', '/%c3%bcber']);
    // What encodeURIComponent writes, a check in an app may compare with.
    for (const text of ['c++', 'a/b', 'a b', '50%', 'x:y@z', 'q?#', 'über', "it's (a) *!~-_."]) {
      const path = `/${encodeURIComponent(text)}`;
      expect((await sees(path))?.[0]).toBe(path);
    }
    expect((await sees('/a//b/%FF%zz'))?.[0]).toBe('/a//b/%FF%zz');
  });

  it('is not gone round by an address a disk reads in another way', async () => {
    const get = await serve(byPathname((pathname) => pathname === '/secret/plan.txt' || pathname.startsWith('/admin')));
    for (const path of ['/admin', '/%61dmin', '/secret/plan.txt', '/%73ecret/plan%2Etxt']) expect([path, (await get(path)).status]).toEqual([path, 403]);
    for (const path of ['/x%2F..%2Fadmin', '/%2Fadmin', '/%2F%2fadmin%2F', '/x/y/%2e%2e%2F%2E%2E%2fadmin', '/secret%2Fplan.txt', '/secret%2fplan.txt', '/secret//plan.txt', '/x/..//secret///plan.txt?a=1', '/__vura/%2e%2e%2fsecret/plan.txt']) {
      expect([path, (await get(path)).status]).toEqual([path, 403]);
    }
  });

  it('changes no answer when it lets a request through', async () => {
    const seen = vi.fn();
    const [open, guarded] = [await serve(), await serve({ default: (ctx) => { seen(ctx.pathname, ctx.url.search); } })];
    for (const path of [...FILES, ...PLAN, ...PRIVATE, ...API, ...NAMES, '/back%5Cslash.txt', '/files//a', '/files/a%2Fb', '/live/%FF', '/none%2Fhere', '/']) {
      expect([path, await guarded(path)]).toEqual([path, await open(path)]);
    }
    const sees = async (path: string) => { await guarded(path); return seen.mock.lastCall?.join(''); };
    expect(await sees('/secret%2F%2Fplan.txt?a=1')).toBe('/secret/plan.txt?a=1');
    expect(await sees('/c%2B%2B//index.html')).toBe('/c%2B%2B/index.html');
    expect(await sees('/back%5Cslash.txt')).toBe('/back%5Cslash.txt');
    // No file is there: a catch-all page gets the path as it is, and so does the middleware.
    expect(await sees('/files//a%2Fb')).toBe('/files//a%2Fb');
  });

  it('gets the captured value as text when only the text matches', async () => {
    const params = async (matcher: string, path: string) => {
      let got: unknown;
      await createMiddlewareRunner({ config: { matcher }, default: (ctx) => { got = ctx.params; } }).run(new Request(`https://app.test${path}`));
      return got;
    };
    expect(await params('/über/:id', '/%C3%BCber/caf%C3%A9')).toEqual({ id: 'café' });
    expect(await params('/über/:id', '/%C3%BCber/a%2Fb')).toEqual({ id: 'a%2Fb' });
    expect(await params('/über/:path*', '/%C3%BCber/%2561%0Ab')).toEqual({ path: '%61\nb' });
    // A check such as `ctx.params.slug === 'private'` holds for each spelling, as one on `ctx.pathname` does.
    expect(await params('/docs/:slug', '/docs/%70rivate')).toEqual({ slug: 'private' });
    expect(await params('/files/:path*', '/files/%70rivate/%7ea%2fb')).toEqual({ path: 'private/~a%2Fb' });
    expect(await params('/docs/:slug', '/docs/%2570rivate')).toEqual({ slug: '%2570rivate' });
    // As before for a pattern that matches the address as it was sent.
    expect(await params('/team/:id', '/team/caf%C3%A9')).toEqual({ id: 'caf%C3%A9' });
    expect(await params('/docs/:path*', '/docs')).toStrictEqual({});
  });
});
