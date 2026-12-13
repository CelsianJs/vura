// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { h, hydrate } from 'what-framework';
import { renderToString } from 'what-framework/server';
import { ServerFragment, loadFragments } from '../src/fragment.js';
import { fragmentResponse } from '../src/fragment-server.js';

const shell = (src = '/api/greeting') => h(ServerFragment, {
  src, fallback: h('a', { href: '/account' }, 'Open account'),
});

function prerender(...trees: ReturnType<typeof shell>[]) {
  const html = trees.map(tree => renderToString(tree)).join('');
  document.body.replaceChildren(document.createRange().createContextualFragment(html));
}

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('deferred What fragments', () => {
  it('renders a usable shell before any request; hydrates and swaps only after success', async () => {
    let resolve!: (res: Response) => void;
    const fetcher = vi.fn(() => new Promise<Response>(done => { resolve = done; }));
    vi.stubGlobal('fetch', fetcher);
    prerender(shell());
    expect(fetcher).not.toHaveBeenCalled();
    expect(document.querySelector('a')?.getAttribute('href')).toBe('/account');
    const mismatch = vi.fn();
    const unmount = hydrate(shell(), document.body, { onHydrationError: mismatch });
    try {
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
      expect(mismatch).not.toHaveBeenCalled();
      expect(document.body.textContent).toBe('Open account');
      expect(fetcher).toHaveBeenCalledWith(new URL('/api/greeting', location.origin), expect.objectContaining({
        credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error',
      }));
      resolve(fragmentResponse(h('p', { class: 'greeting' }, 'Hi ', h('strong', null, '<img src=x> & Jane'))));
      await vi.waitFor(() => expect(document.querySelector('p.greeting')?.textContent).toBe('Hi <img src=x> & Jane'));
      expect(document.querySelector('img, a')).toBeNull();
    } finally {
      unmount();
    }
  });

  it('aborts the hybrid request when its owner is disposed', async () => {
    const fetcher = vi.fn((_url: URL, _init: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', fetcher);
    prerender(shell());
    const unmount = hydrate(shell(), document.body);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    unmount();
    expect(fetcher.mock.calls[0]![1].signal?.aborted).toBe(true);
  });

  it('enhances static placeholders independently and retries only failed loads', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(fragmentResponse(h('strong', null, 'News')))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(fragmentResponse(h('em', null, 'Signed in')));
    vi.stubGlobal('fetch', fetcher);
    prerender(shell('/api/news'), shell());
    expect(fetcher).not.toHaveBeenCalled();
    expect(await loadFragments()).toBe(1);
    expect(document.body.textContent).toBe('NewsOpen account');
    expect(await loadFragments()).toBe(1);
    expect(document.body.textContent).toBe('NewsSigned in');
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it.each(['https://example.org/api/private', '//example.org/api/private', '/api/../outside', '/other'])(
    'does not request an invalid source: %s', async src => {
      const fetcher = vi.fn();
      vi.stubGlobal('fetch', fetcher);
      prerender(shell(src));
      expect(await loadFragments()).toBe(0);
      expect(fetcher).not.toHaveBeenCalled();
      expect(document.body.textContent).toBe('Open account');
    },
  );

  it.each([
    ['<script>alert(1)</script>'], ['<p onclick="alert(1)">bad</p>'], ['<svg onload="alert(1)"/>'],
    ['<a href="javascript:alert(1)">bad</a>'], ['<img src="https://example.org"/>'],
    ['<p style="display:none">bad</p>'], ['<p>unclosed'], ['<!DOCTYPE html>'], [''],
    ['<p>denied</p>', 403], ['<p>unmarked</p>', 200, ''], ['<p>unexpected</p>', 200, '1', 'text/plain'],
  ] as const)('keeps the fallback instead of inserting %s', async (html, status = 200, marker = '1', type: string = 'text/html') => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(html, {
      status, headers: { 'Content-Type': type, 'X-Vura-Fragment': marker },
    })));
    prerender(shell());
    const link = document.querySelector('a');
    expect(await loadFragments()).toBe(0);
    expect(document.querySelector('a')).toBe(link);
    expect(document.body.textContent).toBe('Open account');
  });
});
