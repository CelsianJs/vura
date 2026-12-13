import { afterEach, describe, expect, it, vi } from 'vitest';
import { h } from 'what-framework';
import { DRAFT_COOKIE_NAME, disableDraft, enableDraft, isDraftMode } from '../src/draft.js';
import { createVuraCache } from '../src/runtime/cache.js';
import { useLoaderData } from '../src/runtime/loader.js';
import { buildWhatRoutes, createPagesHandler } from '../src/runtime/pages.js';
import { encodePayload, signPayload } from '../src/signed-cookie.js';

const options = { secret: 'test-draft-key-'.repeat(3) };
const read = (cookie: string) => isDraftMode({ headers: { cookie } }, options);
const cookieOf = (response: Response) => response.headers.get('set-cookie')!.split(';')[0];

afterEach(() => vi.restoreAllMocks());

describe('CMS draft grants', () => {
  it('issues a host-only, private redirect and reads the same grant on Web and Node', () => {
    const response = enableDraft(options, '/stories/café?lang=fr#intro');
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/stories/caf%C3%A9?lang=fr#intro');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const header = response.headers.get('set-cookie')!;
    expect(header).toMatch(/^__Host-vura-draft=v1\.\d+\.[\w-]{43};/);
    for (const attribute of ['HttpOnly', 'Secure', 'Path=/', 'SameSite=Lax', 'Max-Age=3600']) {
      expect(header.split('; ')).toContain(attribute);
    }
    expect(header).not.toMatch(/Domain=/i);
    expect(header).not.toContain(options.secret);
    const cookie = cookieOf(response);
    expect(read('other=x; ' + cookie)).toBe(true);
    expect(isDraftMode({ headers: { cookie: ['other=x', cookie] } }, options)).toBe(true);
    expect(isDraftMode(new Request('https://example.test', { headers: { cookie } }), options)).toBe(true);
  });

  it('checks absolute expiry on the server, even if a client replays the cookie', () => {
    const now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const response = enableDraft({ ...options, maxAge: 10 });
    expect(response.headers.get('set-cookie')).toContain('Max-Age=10;');
    const cookie = cookieOf(response);
    clock.mockReturnValue(now + 9999);
    expect(read(cookie)).toBe(true);
    clock.mockReturnValue(now + 10000);
    expect(read(cookie)).toBe(false);
    expect(read(cookie.replace(String(now + 10000), String(now + 20000)))).toBe(false);
  });

  it('bypasses both sides of ISR for any draft cookie, but only renders verified drafts', async () => {
    const routes = buildWhatRoutes([{
      urlPattern: '/story', mode: 'server', config: { revalidate: 60 },
      filePath: 'src/pages/story.tsx', layouts: [], hasLoader: true, hasGetServerData: false,
      module: {
        loader: ({ request }) => ({ draft: isDraftMode(request, options) }),
        default: () => h('p', null, (useLoaderData() as { draft: boolean }).draft ? 'unpublished' : 'live'),
      },
    }]);
    const { engine } = createVuraCache({});
    const cache = vi.spyOn(engine, 'handle');
    const handle = createPagesHandler({ routes, cache: engine });
    const visit = (cookie: string) => handle(new Request('https://site.test/story', { headers: { cookie } }));
    const signed = cookieOf(enableDraft(options));
    const cases = [
      [signed, 'unpublished'],
      ['a=x; ' + signed.replace('=', ' ='), 'unpublished'],
      [DRAFT_COOKIE_NAME + '=forged', 'live'],
      [DRAFT_COOKIE_NAME + '=', 'live'],
    ] as const;
    for (const [cookie, expected] of cases) {
      const response = await visit(cookie);
      expect(await response.text()).toContain('<p>' + expected + '</p>');
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(cache).not.toHaveBeenCalled();
    }
    expect(await (await visit('other=x')).text()).toContain('<p>live</p>');
    expect(cache).toHaveBeenCalledOnce();
  });

  it('never grants access by presence, a bad signature, or an ordinary signed session', () => {
    expect(isDraftMode(undefined, options)).toBe(false);
    expect(read('')).toBe(false);
    const cookie = cookieOf(enableDraft(options));
    const forged = cookie.slice(0, -1) + (cookie.endsWith('x') ? 'y' : 'x');
    expect(read(forged)).toBe(false);
    expect(read(forged + '; ' + cookie)).toBe(false);
    expect(isDraftMode({ headers: { cookie } }, { secret: options.secret + '2' })).toBe(false);
    const data = encodePayload('{"draft":true}');
    for (const raw of ['', 'true', '%zz', '0'.repeat(5000), data + '.' + signPayload(options.secret, data)]) {
      expect(read(DRAFT_COOKIE_NAME + '=' + raw)).toBe(false);
    }
  });

  it('clears the exact cookie without a key and redirects to a public path', () => {
    const response = disableDraft();
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('set-cookie')).toBe('__Host-vura-draft=; HttpOnly; Max-Age=0; Path=/; SameSite=Lax; Secure');
    expect(read(cookieOf(response))).toBe(false);
  });

  it('fails closed on an invalid key or lifetime', () => {
    for (const secret of ['', 'x'.repeat(31), undefined as unknown as string]) {
      expect(() => enableDraft({ secret })).toThrow(/secret/);
      expect(() => isDraftMode(undefined, { secret })).toThrow(/secret/);
    }
    for (const maxAge of [0, -1, 1.5, NaN, Infinity, 86401]) {
      expect(() => enableDraft({ ...options, maxAge })).toThrow(/maxAge/);
    }
  });

  it('rejects external and ambiguous redirects at both boundaries', () => {
    for (const path of [
      '', 'relative', 'https://evil.test', '//evil.test', '///evil.test', '/\\evil.test',
      '/\t/evil.test', '/a\r\nLocation: https://evil.test', '/%2fevil.test', '/%5Cevil.test',
      '/.//evil.test', '/%2e//evil.test', '/foo/..//evil.test',
    ]) {
      expect(() => enableDraft(options, path), path).toThrow(/local path/);
      expect(() => disableDraft(path), path).toThrow(/local path/);
    }
  });
});
