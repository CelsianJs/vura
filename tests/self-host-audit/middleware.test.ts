/**
 * Project middleware, proven in a built and booted application.
 *
 * Vura had lifecycle hooks (`src/api/_hooks.ts`) that ran for API routes only:
 * verified by execution, an `onRequest` hook fires for `/api/hello` and does
 * not fire for a server-rendered page or a static one. So the most ordinary
 * requirement there is, an auth guard that keeps an unauthenticated visitor
 * away from a page before it renders, had nowhere to live.
 *
 * These assertions run against the real thing: scaffold, build, boot, HTTP.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { scaffoldAndBuild, bootServer } from './helpers.js';

let app: Awaited<ReturnType<typeof scaffoldAndBuild>>;
let server: Awaited<ReturnType<typeof bootServer>>;

beforeAll(async () => {
  app = await scaffoldAndBuild();
  server = await bootServer({ NODE_ENV: 'production', PORT: '0' });
}, 300_000);

afterAll(async () => {
  await server?.kill();
});

const base = () => server.url;
const AUTHED = { cookie: 'session=letmein' };

describe('W1: middleware guards a page', () => {
  it('redirects an unauthenticated request before the page renders', async () => {
    const res = await fetch(`${base()}/guarded`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/login');
    // The page's content must not appear in the redirect body.
    expect(await res.text()).not.toContain('SECRET-CONTENT');
  });

  it('lets an authenticated request through to the page', async () => {
    const res = await fetch(`${base()}/guarded`, { headers: AUTHED });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('SECRET-CONTENT');
  });
});

describe('W2: middleware guards an API route', () => {
  it('redirects an unauthenticated API request', async () => {
    const res = await fetch(`${base()}/api/guarded`, { redirect: 'manual' });
    expect(res.status).toBe(302);
  });

  it('lets an authenticated API request through', async () => {
    const res = await fetch(`${base()}/api/guarded`, { headers: AUTHED });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ secret: true });
  });
});

it('keeps middleware decisions private on each Node response path', async () => {
  for (const path of ['/guarded', '/guarded/static', '/api/guarded']) {
    for (const headers of [{}, AUTHED]) {
      const res = await fetch(base() + path, { redirect: 'manual', headers });
      expect(res.status).toBe('cookie' in headers ? 200 : 302);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
  }
  expect((await fetch(base() + '/')).headers.get('cache-control')).toContain('public');
});

describe('W3: the matcher decides what runs', () => {
  it('leaves unmatched paths alone', async () => {
    // No cookie, and no redirect: this path is outside the matcher.
    const res = await fetch(`${base()}/`, { redirect: 'manual' });
    expect(res.status).toBe(200);
  });

  it('does not attach its header to unmatched paths', async () => {
    const res = await fetch(`${base()}/`);
    expect(res.headers.get('x-vura-middleware')).toBeNull();
  });
});

describe('W4: headers set without short-circuiting', () => {
  it('merges onto the page response', async () => {
    const res = await fetch(`${base()}/guarded`, { headers: AUTHED });
    expect(res.headers.get('x-vura-middleware')).toBe('ran');
  });

  it('merges onto the API response', async () => {
    const res = await fetch(`${base()}/api/guarded`, { headers: AUTHED });
    expect(res.headers.get('x-vura-middleware')).toBe('ran');
  });

  it('is present on the redirect it produced', async () => {
    const res = await fetch(`${base()}/guarded`, { redirect: 'manual' });
    expect(res.headers.get('x-vura-middleware')).toBe('ran');
  });
});

describe('W5: the build emits it', () => {
  it('bundles src/middleware.ts next to the server entry', () => {
    expect(existsSync(join(app.dir, 'dist', 'server', 'middleware.js'))).toBe(true);
  });

  it('records it in the manifest', () => {
    expect(app.readManifest().middleware).toBe('src/middleware.ts');
  });
});

/**
 * The verified session, read where pages are decided. A middleware that only
 * tests whether `vura_session` is present lets `vura_session=forged` straight
 * through to the page; `readSession` verifies the signature `cookieSession`
 * wrote with the same secret, so only a real login gets in.
 */
describe('W6: readSession guards pages with the cookieSession signature', () => {
  async function login(user: string): Promise<string> {
    const res = await fetch(`${base()}/api/session/login?user=${user}`, { method: 'POST' });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get('set-cookie');
    expect(setCookie).toContain('vura_session=');
    return setCookie!.split(';')[0]!;
  }

  it('redirects a forged, tampered or absent session cookie before the page renders', async () => {
    const real = await login('alice');
    const [, value] = real.split('=');
    const dot = value!.lastIndexOf('.');
    const forgedPayload = Buffer.from(JSON.stringify({ user: 'mallory' })).toString('base64url');
    for (const cookie of [
      undefined,
      'vura_session=forged',
      `vura_session=${forgedPayload}.${value!.slice(dot + 1)}`,
      `vura_session=${value!.slice(0, dot)}.AAAA${value!.slice(dot + 5)}`,
    ]) {
      const res = await fetch(`${base()}/members`, {
        redirect: 'manual',
        headers: { accept: 'text/html', ...(cookie ? { cookie } : {}) },
      });
      expect(res.status, String(cookie)).toBe(302);
      expect(res.headers.get('location')).toBe('/login');
      expect(await res.text()).not.toContain('MEMBER:');
    }
  });

  it('lets a real login cookie through, and the loader reads the same session', async () => {
    const cookie = await login('alice');
    const res = await fetch(`${base()}/members`, { headers: { accept: 'text/html', cookie } });
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/MEMBER:(<!--.*?-->)?alice/);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('never serves one visitor the session-derived HTML of another on an ISR page', async () => {
    const alice = await login('alice');
    const bob = await login('bob');
    for (const [cookie, user, other] of [[alice, 'alice', 'bob'], [bob, 'bob', 'alice'], [alice, 'alice', 'bob']]) {
      const res = await fetch(`${base()}/members/isr`, { headers: { accept: 'text/html', cookie: cookie! } });
      const html = await res.text();
      expect(html).toMatch(new RegExp(`MEMBER:(<!--.*?-->)?${user}`));
      expect(html).not.toContain(other);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
  });

  it('signs out: the cleared session no longer passes the guard', async () => {
    const cookie = await login('alice');
    const out = await fetch(`${base()}/api/session/logout`, { method: 'POST', headers: { cookie } });
    const cleared = out.headers.get('set-cookie')!.split(';')[0]!;
    const res = await fetch(`${base()}/members`, { redirect: 'manual', headers: { cookie: cleared } });
    expect(res.status).toBe(302);
  });
});
