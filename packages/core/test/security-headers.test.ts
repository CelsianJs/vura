import { describe, expect, it } from 'vitest';
import { Buffer } from 'node:buffer';
import {
  checkSecurityConfig,
  resolveSecurityHeaders,
  withSecurityHeaders,
  setSecurityHeaders,
  isSecurityHeader,
  securityHeadersSource,
} from '../src/security-headers.js';
import { generateFunctionEntry, generateServerEntry } from '../src/build.js';
import type { ApiRoute, RouteManifest } from '../src/manifest.js';

const DEFAULTS: Array<[string, string]> = [
  ['x-content-type-options', 'nosniff'],
  ['referrer-policy', 'strict-origin-when-cross-origin'],
  ['x-frame-options', 'SAMEORIGIN'],
];

describe('checkSecurityConfig', () => {
  it('accepts unset, false, true and a map of strings and false', () => {
    expect(checkSecurityConfig(undefined, 'vura.config security')).toBeUndefined();
    for (const value of [{}, { headers: false }, { headers: true }, { headers: { 'X-Frame-Options': 'DENY', 'referrer-policy': false } }]) {
      expect(checkSecurityConfig(value, 'vura.config security')).toBe(value);
    }
  });

  it.each([
    [false, /vura\.config security must be an object/],
    [{ headers: 'off' }, /vura\.config security\.headers must be false/],
    [{ headers: ['x-frame-options'] }, /vura\.config security\.headers must be false/],
    [{ headers: { 'x-frame-options': 1 } }, /security\.headers\["x-frame-options"\] must be a non-empty single-line string/],
    [{ headers: { 'x-frame-options': true } }, /security\.headers\["x-frame-options"\]/],
    [{ headers: { 'x-frame-options': '' } }, /security\.headers\["x-frame-options"\]/],
    [{ headers: { 'x-evil': 'a\r\nset-cookie: b' } }, /security\.headers\["x-evil"\]/],
    // Each line break and NUL on its own: Node rejects a bare \n in a value at
    // send time, not at config time, so the check is the only early refusal.
    [{ headers: { 'x-evil': 'a\nset-cookie: b' } }, /security\.headers\["x-evil"\]/],
    [{ headers: { 'x-evil': 'a\rb' } }, /security\.headers\["x-evil"\]/],
    [{ headers: { 'x-evil': 'a\0b' } }, /security\.headers\["x-evil"\]/],
    [{ headers: { 'bad name': 'x' } }, /invalid header name "bad name"/],
  ])('rejects %j naming the key', (value, message) => {
    expect(() => checkSecurityConfig(value, 'vura.config security')).toThrow(message);
  });
});

describe('resolveSecurityHeaders', () => {
  it('is the three defaults when unset', () => {
    expect(resolveSecurityHeaders()).toEqual(DEFAULTS);
    expect(resolveSecurityHeaders({ headers: true })).toEqual(DEFAULTS);
  });

  it('is empty with headers: false', () => {
    expect(resolveSecurityHeaders({ headers: false })).toEqual([]);
  });

  it('changes, removes and adds single headers, names case-insensitive', () => {
    expect(resolveSecurityHeaders({
      headers: { 'X-Frame-Options': 'DENY', 'Referrer-Policy': false, 'Strict-Transport-Security': 'max-age=63072000' },
    })).toEqual([
      ['x-content-type-options', 'nosniff'],
      ['x-frame-options', 'DENY'],
      ['strict-transport-security', 'max-age=63072000'],
    ]);
  });
});

describe('applying the headers', () => {
  it('withSecurityHeaders keeps a header the response already has', () => {
    const res = withSecurityHeaders(new Response('x', { headers: { 'X-Frame-Options': 'DENY' } }), DEFAULTS);
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('withSecurityHeaders copies a response whose headers are immutable', async () => {
    const res = withSecurityHeaders(Response.redirect('https://example.com/next', 302), DEFAULTS);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://example.com/next');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  });

  it('setSecurityHeaders leaves a header already set on a Node response', () => {
    const headers = new Map<string, string>([['x-frame-options', 'DENY']]);
    setSecurityHeaders({ hasHeader: (n) => headers.has(n), setHeader: (n, v) => headers.set(n, v) }, DEFAULTS);
    expect(Object.fromEntries(headers)).toEqual({
      'x-frame-options': 'DENY',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
    });
    expect(isSecurityHeader(DEFAULTS, 'X-Frame-Options')).toBe(true);
    expect(isSecurityHeader(DEFAULTS, 'x-vura-middleware')).toBe(false);
  });
});

describe('securityHeadersSource, the copy inlined into generated entries', () => {
  // The Lambda and Cloudflare handlers cannot import core, so they run this
  // source text instead of the helpers above. Evaluate it the way they do.
  const inlined = new Function(`${securityHeadersSource(DEFAULTS)}\nreturn { withSecurityHeaders, withSecurityHeaderRecord };`)() as {
    withSecurityHeaders(response: Response): Response;
    withSecurityHeaderRecord(headers: Record<string, string> | undefined): Record<string, string>;
  };

  it('withSecurityHeaderRecord keeps an app header whatever its case, and adds the rest', () => {
    expect(inlined.withSecurityHeaderRecord({ 'X-Frame-Options': 'DENY', 'content-type': 'text/plain' })).toEqual({
      'X-Frame-Options': 'DENY',
      'content-type': 'text/plain',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
    });
    expect(inlined.withSecurityHeaderRecord({ 'x-frame-options': 'DENY' })['x-frame-options']).toBe('DENY');
    expect(inlined.withSecurityHeaderRecord(undefined)).toEqual(Object.fromEntries(DEFAULTS));
  });

  it('withSecurityHeaders keeps an app header and copies an immutable response', () => {
    const kept = inlined.withSecurityHeaders(new Response('x', { headers: { 'X-Frame-Options': 'DENY' } }));
    expect(kept.headers.get('x-frame-options')).toBe('DENY');
    expect(kept.headers.get('x-content-type-options')).toBe('nosniff');
    const copied = inlined.withSecurityHeaders(Response.redirect('https://example.com/next', 302));
    expect(copied.headers.get('location')).toBe('https://example.com/next');
    expect(copied.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  });
});

const route: ApiRoute = { filePath: 'src/api/item.ts', urlPattern: '/api/item', methods: ['GET', 'POST'], kind: 'serverless', config: {} };

async function loadFunction(security?: Parameters<typeof generateFunctionEntry>[3]) {
  const routeSource = `
export function GET(_req, reply) { return reply.json({ ok: true }); }
export function POST(_req, reply) { reply.header('x-frame-options', 'DENY'); return reply.json({ ok: true }); }
`;
  const routeUrl = `data:text/javascript;base64,${Buffer.from(routeSource).toString('base64')}`;
  const source = generateFunctionEntry(route, '/tmp', null, security)
    .replace(/from '\.\/route\.js';/, `from '${routeUrl}';`);
  return (await import(/* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)).default;
}

describe('the generated serverless function entry', () => {
  it('sends the defaults on a handler reply, a 405, and keeps a route-set header', async () => {
    const fn = await loadFunction();
    const ok = await fn.fetch(new Request('http://x/api/item'));
    const notAllowed = await fn.fetch(new Request('http://x/api/item', { method: 'DELETE' }));
    const framed = await fn.fetch(new Request('http://x/api/item', { method: 'POST' }));
    for (const res of [ok, notAllowed]) {
      for (const [name, value] of DEFAULTS) expect(res.headers.get(name), `${name} on ${res.status}`).toBe(value);
    }
    expect(notAllowed.status).toBe(405);
    expect(framed.headers.get('x-frame-options')).toBe('DENY');
  });

  it('follows vura.config security', async () => {
    const off = await (await loadFunction({ headers: false })).fetch(new Request('http://x/api/item'));
    for (const [name] of DEFAULTS) expect(off.headers.get(name)).toBeNull();
    const changed = await (await loadFunction({ headers: { 'x-frame-options': 'DENY', 'referrer-policy': false } }))
      .fetch(new Request('http://x/api/item'));
    expect(changed.headers.get('x-frame-options')).toBe('DENY');
    expect(changed.headers.get('referrer-policy')).toBeNull();
  });

  it('refuses an invalid security config at build time', () => {
    expect(() => generateFunctionEntry(route, '/tmp', null, { headers: { 'x-frame-options': 1 as never } }))
      .toThrow(/vura\.config security\.headers\["x-frame-options"\]/);
  });
});

describe('the generated server entry', () => {
  const manifest: RouteManifest = { api: [], pages: [], layouts: [], timestamp: '2026-01-01T00:00:00.000Z' };
  it('threads vura.config security into startVuraServer', () => {
    expect(generateServerEntry(manifest, '/tmp', null, undefined, undefined, { headers: false }))
      .toContain('  security: {"headers":false},');
    expect(generateServerEntry(manifest, '/tmp')).not.toContain('security:');
  });

  it('refuses an invalid security config', () => {
    expect(() => generateServerEntry(manifest, '/tmp', null, undefined, undefined, { headers: 'none' as never }))
      .toThrow(/vura\.config security\.headers must be false/);
  });
});
