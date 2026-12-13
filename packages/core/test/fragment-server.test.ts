import { afterEach, describe, expect, it, vi } from 'vitest';
import { h, useSignal } from 'what-framework';
import { createFragmentCache, fragmentResponse } from '../src/fragment-server.js';
import { createApiApp } from '../src/runtime/api-app.js';

afterEach(() => vi.useRealTimers());

describe('fragment API responses', () => {
  it('runs the What component for each visitor without ever sharing personalized output', async () => {
    let renders = 0;
    function Greeting({ name }: { name: string }) {
      const user = useSignal(name);
      renders++;
      return h('strong', null, () => user());
    }
    const app = createApiApp({ routes: [{
      urlPattern: '/api/greeting', filePath: 'src/api/greeting.ts', kind: 'serverless', methods: ['GET'], config: {},
      module: {
        GET: (req: Request) => fragmentResponse(h(Greeting, { name: req.headers.get('cookie') ?? 'guest' })),
      },
    }] });
    const visit = (cookie: string) => app.handle(new Request('http://test/api/greeting', { headers: { cookie } }));
    const [alice, bob] = await Promise.all([visit('name=Alice'), visit('name=<Bob>')]);
    expect(alice.headers.get('content-type')).toMatch(/^text\/html/);
    expect(alice.headers.get('cache-control')).toBe('private, no-store');
    expect(alice.headers.get('x-vura-fragment')).toBe('1');
    expect(alice.headers.get('content-security-policy')).toContain('sandbox');
    expect(await alice.text()).toBe('<strong>name=Alice</strong>');
    expect(await bob.text()).toBe('<strong>name=&lt;Bob&gt;</strong>');
    await visit('name=Alice');
    expect(renders).toBe(3);
  });
});

describe('explicit public fragment cache', () => {
  const options = { scope: 'public', ttlMs: 200, maxEntries: 2 } as const;

  it('deduplicates work per key and instance, returns fresh responses and expires at the TTL', async () => {
    vi.useFakeTimers();
    const cache = createFragmentCache(options);
    const render = vi.fn(async () => h('p', null, String(render.mock.calls.length)));
    const [a, b] = await Promise.all([cache.get('en', render), cache.get('en', render)]);
    expect(a).not.toBe(b);
    expect(a.headers.get('cache-control')).toBe('private, no-store');
    expect(await a.text()).toBe('<p>1</p>');
    expect(await b.text()).toBe('<p>1</p>');
    expect(await (await createFragmentCache(options).get('en', render)).text()).toBe('<p>2</p>');
    vi.advanceTimersByTime(199);
    expect(await (await cache.get('en', render)).text()).toBe('<p>1</p>');
    vi.advanceTimersByTime(1);
    expect(await (await cache.get('en', render)).text()).toBe('<p>3</p>');
  });

  it('evicts the least recently used key and supports delete, clear and zero capacity', async () => {
    const cache = createFragmentCache(options);
    const render = vi.fn(() => h('p', null, 'public'));
    for (const key of ['a', 'b', 'a', 'c', 'a', 'b']) await cache.get(key, render);
    expect(render).toHaveBeenCalledTimes(4);
    expect(cache.delete('a')).toBe(true);
    expect(cache.delete('c')).toBe(false);
    cache.clear();
    expect(cache.delete('b')).toBe(false);
    const disabled = createFragmentCache({ ...options, maxEntries: 0 });
    await disabled.get('a', render);
    await disabled.get('a', render);
    expect(render).toHaveBeenCalledTimes(6);
  });

  it('starts result TTL at completion without letting an invalidated render repopulate the cache', async () => {
    vi.useFakeTimers();
    const cache = createFragmentCache(options);
    const slow = async () => {
      await new Promise(resolve => setTimeout(resolve, 100));
      return h('p', null, 'slow');
    };
    const fast = () => h('p', null, 'fast');
    const pending = cache.get('a', slow);
    const invalidated = cache.get('b', slow);
    cache.delete('b');
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([pending, invalidated]);
    vi.advanceTimersByTime(100);
    expect(await (await cache.get('a', fast)).text()).toBe('<p>slow</p>');
    expect(await (await cache.get('b', fast)).text()).toBe('<p>fast</p>');
  });

  it('bounds pending work in the map; a late failure cannot remove a newer value', async () => {
    const cache = createFragmentCache({ ...options, maxEntries: 1 });
    let reject!: (error: Error) => void;
    const pending = cache.get('a', () => new Promise((_, fail) => { reject = fail; }));
    const render = vi.fn(() => h('p', null, 'new'));
    await cache.get('b', render);
    await cache.get('a', render);
    reject(new Error('late'));
    await expect(pending).rejects.toThrow('late');
    await cache.get('a', render);
    expect(render).toHaveBeenCalledTimes(2);
    await expect(cache.get('c', () => { throw new Error('retry'); })).rejects.toThrow('retry');
    expect(await (await cache.get('c', render)).text()).toBe('<p>new</p>');
  });

  it('fails closed for implicit sharing, unbounded limits, invalid TTLs and empty keys', async () => {
    expect(() => createFragmentCache({ ...options, scope: undefined as never })).toThrow(/public/);
    for (const maxEntries of [-1, 1.5, Infinity]) {
      expect(() => createFragmentCache({ ...options, maxEntries })).toThrow(/maxEntries/);
    }
    for (const ttlMs of [0, NaN, Infinity, -1, 0.1]) {
      expect(() => createFragmentCache({ ...options, ttlMs })).toThrow(/ttlMs/);
    }
    await expect(createFragmentCache(options).get(' ', () => h('p'))).rejects.toThrow(/key/);
  });
});
