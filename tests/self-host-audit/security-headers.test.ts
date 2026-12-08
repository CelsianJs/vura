/**
 * Default security headers on every kind of response a built app sends, from
 * the packed tarballs over real HTTP.
 *
 * Each response path writes its own headers: the static layer, Celsian's API
 * replies, server actions, the page renderer, the 404 and the health route.
 * A default applied in one of them and not another is the bug this file
 * exists to catch, so it asks each one.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { scaffoldAndBuild, buildVariant, bootServer } from './helpers.js';

const DEFAULTS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'SAMEORIGIN',
};

let server: Awaited<ReturnType<typeof bootServer>>;
let optedOut: Awaited<ReturnType<typeof bootServer>>;

beforeAll(async () => {
  const app = await scaffoldAndBuild();
  server = await bootServer({ NODE_ENV: 'production', PORT: '0' });
  const variant = await buildVariant(app, '{ security: { headers: false } }');
  optedOut = await bootServer({ NODE_ENV: 'production', PORT: '0' }, variant.dir);
}, 300_000);

afterAll(async () => {
  await server?.kill();
  await optedOut?.kill();
});

/** One request per response path; `init` for the ones that need a method or body. */
const PATHS: Array<[string, string, RequestInit?]> = [
  ['a static page', '/'],
  ['a server page', '/hooks/server'],
  ['a hybrid page', '/mixed'],
  ['a public/ file', '/robots.txt'],
  ['an API route', '/api/counter'],
  ['a server action token', '/__vura/action'],
  ['a 404 page', '/no-such-page'],
  ['an API 404', '/api/no-such-route'],
  ['a 405', '/api/framed', { method: 'DELETE' }],
  ['the health route', '/__health'],
  ['the task admin endpoint', '/__tasks'],
];

describe('S1: every response carries the default security headers', () => {
  for (const [label, path, init] of PATHS) {
    it(label, async () => {
      const res = await fetch(`${server.url}${path}`, { redirect: 'manual', ...init });
      await res.arrayBuffer();
      for (const [name, value] of Object.entries(DEFAULTS)) {
        expect(res.headers.get(name), `${name} on ${path} (${res.status})`).toBe(value);
      }
    });
  }

  it('a client bundle under /_then/', async () => {
    const html = await (await fetch(`${server.url}/mixed`)).text();
    const src = /<script type="module" src="(\/_then\/[^"]+\.js)"/.exec(html)?.[1];
    expect(src).toBeTruthy();
    const res = await fetch(`${server.url}${src}`);
    await res.arrayBuffer();
    expect(res.status).toBe(200);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });
});

describe('S2: a header the app sets wins over the default', () => {
  it("a middleware redirect carries the defaults, with middleware's own Referrer-Policy", async () => {
    const res = await fetch(`${server.url}/guarded`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('a route that sets X-Frame-Options keeps its own value, and only one', async () => {
    const res = await fetch(`${server.url}/api/framed`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it("middleware's Referrer-Policy replaces the default on a page", async () => {
    const res = await fetch(`${server.url}/guarded`, { headers: { cookie: 'session=letmein' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
  });
});

describe('S3: security.headers false turns the defaults off', () => {
  for (const path of ['/', '/robots.txt', '/api/counter', '/no-such-page']) {
    it(path, async () => {
      const res = await fetch(`${optedOut.url}${path}`);
      await res.arrayBuffer();
      for (const name of Object.keys(DEFAULTS)) expect(res.headers.get(name), name).toBeNull();
    });
  }

  it('still sends a header the app set itself', async () => {
    const res = await fetch(`${optedOut.url}/api/framed`);
    expect(res.headers.get('x-frame-options')).toBe('DENY');
  });
});
