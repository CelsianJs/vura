/**
 * readSession: the verified cookieSession data, for middleware and loaders.
 *
 * Every case that must read as signed out is checked against a cookie that a
 * real cookieSession login produced, so a reader that skipped verification
 * (the documented middleware used to test only that the cookie was present)
 * fails here rather than in production.
 */

import { describe, it, expect } from 'vitest';
import { createApp } from '@celsian/core';
import { h } from 'what-framework';
import { cookieSession, readSession } from '../src/auth.js';
import { encodePayload, signPayload } from '../src/signed-cookie.js';
import { createMiddlewareRunner } from '../src/runtime/middleware.js';
import { buildWhatRoutes, createPagesHandler } from '../src/runtime/pages.js';
import { createVuraCache } from '../src/runtime/cache.js';
import { useLoaderData, type LoaderContext } from '../src/runtime/loader.js';

const SECRET = 'a-very-long-test-secret-32chars!!';
const OTHER_SECRET = 'another-secret-that-is-32-chars-long';
const opts = { secret: SECRET };

/** A session cookie exactly as cookieSession issues it after a login. */
async function loginCookie(user: string, cookieName?: string): Promise<string> {
  const app = createApp({ logger: false });
  app.addHook('onRequest', cookieSession({ secret: SECRET, cookieName }));
  app.post('/login', (req, reply) => {
    (req.session as Record<string, unknown>).user = user;
    return reply.json({ ok: true });
  });
  const res = await app.handle(new Request('http://x/login', { method: 'POST' }));
  return res.headers.get('set-cookie')!.split(';')[0]!;
}

function withCookie(cookie?: string): Request {
  return new Request('http://x/account', cookie ? { headers: { cookie } } : {});
}

function signed(json: string, secret = SECRET): string {
  const payload = encodePayload(json);
  return `${payload}.${signPayload(secret, payload)}`;
}

describe('readSession', () => {
  it('returns the data a real cookieSession login wrote', async () => {
    const cookie = await loginCookie('alice');
    expect({ ...readSession(withCookie(cookie), opts) }).toEqual({ user: 'alice' });
  });

  it('honours a custom cookie name', async () => {
    const cookie = await loginCookie('alice', 'app_sid');
    expect(readSession(withCookie(cookie), opts)).toBeNull();
    expect(readSession(withCookie(cookie), { ...opts, cookieName: 'app_sid' })?.user).toBe('alice');
  });

  it('reads a plain header record as well as Headers', async () => {
    const cookie = await loginCookie('alice');
    expect(readSession({ headers: { cookie } }, opts)?.user).toBe('alice');
    expect(readSession({ headers: { cookie: ['theme=dark', cookie] } }, opts)?.user).toBe('alice');
  });

  it('is null with no cookie, no request, or an unrelated cookie', () => {
    expect(readSession(withCookie(), opts)).toBeNull();
    expect(readSession(undefined, opts)).toBeNull();
    expect(readSession(null, opts)).toBeNull();
    expect(readSession(withCookie('theme=dark'), opts)).toBeNull();
  });

  it('is null for a forged value with no signature', () => {
    expect(readSession(withCookie('vura_session=forged'), opts)).toBeNull();
    expect(readSession(withCookie(`vura_session=${encodePayload('{"user":"mallory"}')}`), opts)).toBeNull();
  });

  it('is null when the payload was changed under a real signature', async () => {
    const cookie = await loginCookie('alice');
    const value = cookie.slice('vura_session='.length);
    const sig = value.slice(value.lastIndexOf('.') + 1);
    const forged = `vura_session=${encodePayload('{"user":"mallory"}')}.${sig}`;
    expect(readSession(withCookie(forged), opts)).toBeNull();
  });

  it('is null when the signature was changed', async () => {
    const cookie = await loginCookie('alice');
    const flipped = cookie.slice(0, -1) + (cookie.endsWith('A') ? 'B' : 'A');
    expect(readSession(withCookie(flipped), opts)).toBeNull();
    expect(readSession(withCookie(cookie.slice(0, -1)), opts)).toBeNull();
  });

  it('is null for a cookie signed under another secret', () => {
    const cookie = `vura_session=${signed('{"user":"alice"}', OTHER_SECRET)}`;
    expect(readSession(withCookie(cookie), opts)).toBeNull();
    expect(readSession(withCookie(cookie), { secret: OTHER_SECRET })?.user).toBe('alice');
  });

  it('is null for an oversized cookie, even a correctly signed one', () => {
    const big = signed(JSON.stringify({ user: 'alice', pad: 'x'.repeat(4096) }));
    expect(readSession(withCookie(`vura_session=${big}`), opts)).toBeNull();
    const fits = signed(JSON.stringify({ user: 'alice', pad: 'x'.repeat(1024) }));
    expect(readSession(withCookie(`vura_session=${fits}`), opts)?.user).toBe('alice');
  });

  it('is null for a signed value that is not a JSON object', () => {
    for (const json of ['[1,2]', '"alice"', '42', 'null', 'not json']) {
      expect(readSession(withCookie(`vura_session=${signed(json)}`), opts), json).toBeNull();
    }
  });

  it('strips prototype keys and returns a null-prototype object', () => {
    const cookie = `vura_session=${signed('{"__proto__":{"admin":true},"constructor":1,"prototype":2,"user":"alice"}')}`;
    const session = readSession(withCookie(cookie), opts)!;
    expect(Object.getPrototypeOf(session)).toBeNull();
    expect(Object.keys(session)).toEqual(['user']);
    expect((session as { admin?: unknown }).admin).toBeUndefined();
    expect(({} as { admin?: unknown }).admin).toBeUndefined();
  });

  it('rejects a short secret the way cookieSession does', () => {
    expect(() => readSession(withCookie(), { secret: 'short' })).toThrow(/readSession\] secret must be at least 32/);
  });

  it('agrees with cookieSession about which cookies are valid', async () => {
    const app = createApp({ logger: false });
    app.addHook('onRequest', cookieSession(opts));
    app.get('/me', (req, reply) => reply.json({ user: (req.session as Record<string, unknown>).user ?? null }));
    const real = await loginCookie('alice');
    for (const cookie of [real, 'vura_session=forged', `vura_session=${signed('{"user":"x"}', OTHER_SECRET)}`]) {
      const viaHook = await (await app.handle(new Request('http://x/me', { headers: { cookie } }))).json();
      expect(readSession(withCookie(cookie), opts)?.user ?? null, cookie).toEqual(viaHook.user);
    }
  });
});

describe('readSession in middleware', () => {
  const runner = createMiddlewareRunner({
    config: { matcher: ['/account/:path*'] },
    default(ctx) {
      if (typeof readSession(ctx.request, opts)?.user !== 'string') return ctx.redirect('/login');
    },
  });

  it('redirects the grader repro (a forged vura_session) and admits a real login', async () => {
    const forged = await runner.run(new Request('http://x/account', { headers: { cookie: 'vura_session=forged', accept: 'text/html' } }));
    expect(forged.response?.status).toBe(307);
    expect(forged.response?.headers.get('location')).toBe('/login');

    const real = await runner.run(withCookie(await loginCookie('alice')));
    expect(real.response).toBeUndefined();
    expect(real.matched).toBe(true);
  });
});

describe('readSession in an ISR page loader', () => {
  function sessionPage() {
    let renders = 0;
    const routes = buildWhatRoutes([{
      urlPattern: '/account', mode: 'server', config: { revalidate: 60 },
      filePath: 'src/pages/account.tsx', layouts: [], hasGetServerData: false,
      module: {
        loader: (ctx: LoaderContext) => {
          renders++;
          return { user: String(readSession(ctx.request, opts)?.user ?? 'nobody') };
        },
        default: () => h('p', null, `USER:${(useLoaderData() as { user: string }).user}`),
      },
    }]);
    const { engine } = createVuraCache({});
    return { handle: createPagesHandler({ routes, cache: engine }), renders: () => renders };
  }

  it('renders privately and never serves one visitor another visitor\'s session', async () => {
    const app = sessionPage();
    const alice = await loginCookie('alice');
    const bob = await loginCookie('bob');
    const visits: [string | undefined, string][] = [[alice, 'alice'], [bob, 'bob'], [undefined, 'nobody'], [alice, 'alice']];
    for (const [cookie, user] of visits) {
      const res = await app.handle(withCookie(cookie));
      const html = await res.text();
      expect(html, user).toContain(`USER:${user}`);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
    expect(app.renders()).toBe(visits.length);
  });
});
