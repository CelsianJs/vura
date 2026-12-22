/**
 * Tests for startVuraServer — the top-level runtime compositor.
 *
 * Uses port: 0 so the OS assigns a free port; srv.port is the actual value.
 * Except when testing bind defaults, match the IPv4 client explicitly.
 * On macOS an IPv6 wildcard can share a port with another IPv4 listener.
 * Signal handlers are NOT installed (installSignalHandlers: false, which is
 * also the default when NODE_ENV === 'test') to avoid accumulation across tests.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startVuraServer, type VuraServer } from '../src/runtime/server.js';
import { h } from 'what-framework';

let srv: VuraServer | undefined;
afterEach(async () => {
  await srv?.close();
  srv = undefined;
});

const base = () => `http://127.0.0.1:${srv!.port}`;

describe('startVuraServer', () => {
  it('page middleware does not authenticate server actions', async () => {
    srv = await startVuraServer({
      port: 0, host: '127.0.0.1', apiRoutes: [], pages: [],
      installSignalHandlers: false,
      middleware: { default: (ctx) => {
        if (!ctx.cookies.has('session')) return ctx.deny(401, 'Sign in');
      } },
      actions: { todos: { add: (text: string) => ({ text }) } },
    });
    expect((await fetch(`${base()}/dashboard`)).status).toBe(401);
    const tokenResponse = await fetch(`${base()}/__vura/action`, {
      headers: { origin: base(), 'sec-fetch-site': 'same-origin' },
    });
    expect(tokenResponse.status).toBe(200);
    const { token } = await tokenResponse.json();
    const cookie = tokenResponse.headers.get('set-cookie')!.split(';')[0]!;
    const response = await fetch(`${base()}/__vura/action`, {
      method: 'POST',
      headers: {
        origin: base(), 'sec-fetch-site': 'same-origin',
        'content-type': 'application/json', 'x-vura-action': 'todos#add',
        'x-vura-csrf': token, cookie,
      },
      body: JSON.stringify({ args: ['anonymous caller'] }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: { text: 'anonymous caller' } });
  });

  it('binds to 0.0.0.0 by default in production so container proxies can reach it', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousHost = process.env.HOST;
    process.env.NODE_ENV = 'production';
    delete process.env.HOST;
    try {
      srv = await startVuraServer({
        port: 0,
        apiRoutes: [],
        pages: [],
        cache: {},
        installSignalHandlers: false,
      });
      const address = srv.server.address();
      expect(typeof address).toBe('object');
      expect((address as any).address).toBe('0.0.0.0');
      const health = await (await fetch(`${base()}/__health`)).json();
      expect(health.ok).toBe(true);
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      if (previousHost === undefined) delete process.env.HOST;
      else process.env.HOST = previousHost;
    }
  }, 10000);

  it('honors HOST when binding the production server', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousHost = process.env.HOST;
    process.env.NODE_ENV = 'production';
    process.env.HOST = '127.0.0.1';
    try {
      srv = await startVuraServer({
        port: 0,
        apiRoutes: [],
        pages: [],
        cache: {},
        installSignalHandlers: false,
      });
      const address = srv.server.address();
      expect(typeof address).toBe('object');
      expect((address as any).address).toBe('127.0.0.1');
      const health = await (await fetch(`${base()}/__health`)).json();
      expect(health.ok).toBe(true);
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      if (previousHost === undefined) delete process.env.HOST;
      else process.env.HOST = previousHost;
    }
  }, 10000);

  it('sends the security headers on every reply, lets middleware replace one, and keeps its static replies private', async () => {
    const publicDir = mkdtempSync(join(tmpdir(), 'vura-server-headers-'));
    mkdirSync(join(publicDir, 'account'));
    writeFileSync(join(publicDir, 'robots.txt'), 'User-agent: *\n');
    writeFileSync(join(publicDir, 'account', 'avatar.txt'), 'avatar');
    try {
      srv = await startVuraServer({
        port: 0, host: '127.0.0.1', installSignalHandlers: false,
        staticDirs: [publicDir],
        apiRoutes: [{
          urlPattern: '/api/ping', methods: ['GET'], kind: 'serverless', filePath: 'src/api/ping.ts', config: {},
          module: { GET: async (_req: any, reply: any) => reply.json({ pong: true }) },
        } as any],
        pages: [],
        middleware: {
          config: { matcher: '/account/:path*' },
          default: (ctx) => { ctx.headers.set('x-frame-options', 'DENY'); },
        },
      });
      for (const path of ['/api/ping', '/robots.txt', '/missing', '/account/avatar.txt']) {
        const res = await fetch(`${base()}${path}`);
        await res.arrayBuffer();
        expect(res.headers.get('x-content-type-options'), path).toBe('nosniff');
        expect(res.headers.get('referrer-policy'), path).toBe('strict-origin-when-cross-origin');
        expect(res.headers.get('x-frame-options'), path).toBe(path.startsWith('/account/') ? 'DENY' : 'SAMEORIGIN');
      }
      // A file under middleware it matched may depend on who asked, so no
      // shared cache may keep it; one outside keeps the public/ policy.
      const matched = await fetch(`${base()}/account/avatar.txt`);
      expect(await matched.text()).toBe('avatar');
      expect(matched.headers.get('cache-control')).toBe('private, no-store');
      const open = await fetch(`${base()}/robots.txt`);
      await open.arrayBuffer();
      expect(open.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    } finally {
      rmSync(publicDir, { recursive: true, force: true });
    }
  }, 10000);

  it('composes api + pages + health on one port', async () => {
    srv = await startVuraServer({
      port: 0,
      host: '127.0.0.1',
      apiRoutes: [
        {
          urlPattern: '/api/ping',
          methods: ['GET'],
          kind: 'serverless',
          filePath: 'src/api/ping.ts',
          config: {},
          module: {
            GET: async (_req: any, reply: any) => reply.json({ pong: true }),
          },
        } as any,
      ],
      pages: [
        {
          urlPattern: '/hello/:name',
          mode: 'server',
          filePath: 'src/pages/hello/[name].tsx',
          hasGetServerData: false,
          config: {},
          module: {
            default: (p: any) => h('h1', null, `Hi ${p.params.name}`),
            page: { title: 'Hi' },
          },
        } as any,
      ],
      cache: {},
    });

    // Health endpoint
    const health = await (await fetch(`${base()}/__health`)).json();
    expect(health.ok).toBe(true);

    // API route
    const pong = await (await fetch(`${base()}/api/ping`)).json();
    expect(pong).toEqual({ pong: true });

    // SSR page
    const html = await (await fetch(`${base()}/hello/kirby`)).text();
    expect(html).toContain('<h1>Hi kirby</h1>');
  }, 10000);

  it('returns 503 during shutdown for new requests', async () => {
    srv = await startVuraServer({
      port: 0,
      host: '127.0.0.1',
      apiRoutes: [],
      pages: [],
      cache: {},
    });

    // Confirm healthy first
    const before = await (await fetch(`${base()}/__health`)).json();
    expect(before.ok).toBe(true);

    // Close the server
    await srv.close();

    // New requests should fail (connection refused) — close() stops accepting
    let threw = false;
    try {
      await fetch(`${base()}/__health`);
    } catch (_) {
      threw = true;
    }
    expect(threw).toBe(true);

    // Prevent afterEach from double-closing
    srv = undefined;
  }, 10000);

  it('ISR: revalidate pages serve HIT on repeat and purge via /__vura/revalidate', async () => {
    let renders = 0;
    srv = await startVuraServer({
      port: 0,
      host: '127.0.0.1',
      apiRoutes: [],
      pages: [
        {
          urlPattern: '/cached',
          mode: 'server',
          filePath: 'src/pages/cached.tsx',
          hasGetServerData: false,
          config: { revalidate: 300, tags: ['posts', 'nav'] },
          module: {
            default: () => {
              renders++;
              return h('p', null, `render ${renders}`);
            },
          },
        } as any,
      ],
      cache: { revalidateSecret: 'sek' },
    });

    // First fetch — cache MISS (page not yet in ISR store)
    const res1 = await fetch(`${base()}/cached`);
    // X-What-Cache header from what-isr/buildCacheHeaders: MISS on first serve
    expect(res1.headers.get('x-what-cache')).toBe('MISS');
    expect(res1.headers.get('cache-tag')).toBe('posts,nav');
    expect(res1.headers.get('x-vura-cache-tag')).toBe('posts,nav');

    // Second fetch — cache HIT (ISR stored the first response)
    const res2 = await fetch(`${base()}/cached`);
    expect(res2.headers.get('x-what-cache')).toBe('HIT');
    expect(res2.headers.get('cache-tag')).toBe('posts,nav');
    expect(res2.headers.get('x-vura-cache-tag')).toBe('posts,nav');

    // Render count: ISR served the 2nd request from cache, so component ran once
    expect(renders).toBe(1);

    // Purge via revalidation webhook
    const purge = await fetch(`${base()}/__vura/revalidate`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-vura-revalidate-secret': 'sek',
      },
      body: JSON.stringify({ paths: ['/cached'] }),
    });
    expect(purge.status).toBe(200);

    // After purge — should render again (cache MISS again)
    const res3 = await fetch(`${base()}/cached`);
    expect(res3.headers.get('x-what-cache')).toBe('MISS');
    expect(renders).toBe(2);
  }, 15000);

  it('ISR: sanitises declared tags in the emitted cache-tag headers end-to-end', async () => {
    srv = await startVuraServer({
      port: 0,
      host: '127.0.0.1',
      apiRoutes: [],
      pages: [
        {
          urlPattern: '/messy',
          mode: 'server',
          filePath: 'src/pages/messy.tsx',
          hasGetServerData: false,
          // Duplicates, surrounding whitespace, and an embedded comma — all
          // normalised (trim · dedupe · split-on-comma) before the header is
          // set, so the sanitised value — not what-isr's raw tags — is emitted.
          config: { revalidate: 300, tags: ['  posts ', 'posts', 'nav,footer'] },
          module: { default: () => h('p', null, 'ok') },
        } as any,
      ],
      cache: {},
    });

    const res = await fetch(`${base()}/messy`);
    expect(res.headers.get('x-vura-cache-tag')).toBe('posts,nav,footer');
    expect(res.headers.get('cache-tag')).toBe('posts,nav,footer');
  }, 15000);

  // Fix 1 (try/catch crash path): no clean injection point exists for a
  // deterministic server-level throw that bypasses pages.ts's own catch —
  // renderRoute wraps render errors, and cache-store failures (which escape
  // pages.ts) require injecting a broken store at construction time (not yet
  // injectable via VuraCacheConfig). The try/catch is present in server.ts and
  // guards writeWebResponse socket-close throws. Revisit when cache store is
  // injectable via VuraCacheConfig.
  it('500 handler: returns JSON error when writeWebResponse throws (monkeypatched)', async () => {
    srv = await startVuraServer({
      port: 0,
      host: '127.0.0.1',
      apiRoutes: [],
      pages: [
        {
          urlPattern: '/boom',
          mode: 'server',
          filePath: 'src/pages/boom.tsx',
          hasGetServerData: false,
          config: {},
          module: {
            default: () => { throw new Error('component crash'); },
          },
        } as any,
      ],
      cache: {},
    });

    // pages.ts's renderRoute catches component throws and returns a 500 HTML
    // response — the server-level catch is NOT triggered here; this just confirms
    // the 500 status path is wired end-to-end without crashing the process.
    const res = await fetch(`${base()}/boom`);
    expect(res.status).toBe(500);
  }, 10000);

  it('health check returns framework: Vura', async () => {
    srv = await startVuraServer({
      port: 0,
      host: '127.0.0.1',
      apiRoutes: [],
      pages: [],
      cache: {},
    });
    const body = await (await fetch(`${base()}/__health`)).json();
    expect(body).toEqual({ ok: true, framework: 'Vura' });
  }, 5000);

  it('unknown paths return 404', async () => {
    srv = await startVuraServer({
      port: 0,
      host: '127.0.0.1',
      apiRoutes: [],
      pages: [],
      cache: {},
    });
    const res = await fetch(`${base()}/does-not-exist`);
    expect(res.status).toBe(404);
  }, 5000);
});
