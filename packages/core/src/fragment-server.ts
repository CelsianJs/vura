import { renderToString } from 'what-framework/server';
import { checkCacheMaxEntries } from './config.js';

type FragmentNode = Parameters<typeof renderToString>[0];
type CacheEntry = { html: string | Promise<string>; expires: number };

function response(html: string): Response {
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'X-Vura-Fragment': '1',
      'Cache-Control': 'private, no-store',
      // Also constrain a direct navigation to the API, outside the fragment reader.
      'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; sandbox",
    },
  });
}

/** Render a What tree for this request only. There is no implicit cache. */
export function fragmentResponse(node: FragmentNode): Response {
  return response(renderToString(node));
}

export interface FragmentCacheOptions {
  /** Only public, request-independent render results may be shared. */
  scope: 'public';
  ttlMs: number;
  /** Includes pending renders. Defaults to 100; zero bypasses storage. */
  maxEntries?: number;
}

/** Per-instance LRU. Store rendered strings, never mutable nodes or a consumed Response. */
export function createFragmentCache({ scope, ttlMs, maxEntries = 100 }: FragmentCacheOptions) {
  if (scope !== 'public') throw new Error('[vura] Fragment caching requires explicit public scope.');
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new Error('[vura] Fragment ttlMs must be a positive integer.');
  }
  checkCacheMaxEntries(maxEntries, 'fragment.maxEntries');
  const entries = new Map<string, CacheEntry>();

  async function get(key: string, render: () => FragmentNode | Promise<FragmentNode>): Promise<Response> {
    if (typeof key !== 'string' || !key.trim()) throw new Error('[vura] A fragment cache key is required.');
    if (maxEntries === 0) return fragmentResponse(await render());

    const now = Date.now();
    const hit = entries.get(key);
    entries.delete(key);
    if (hit && hit.expires > now) {
      entries.set(key, hit);
      return response(await hit.html);
    }

    if (entries.size >= maxEntries) entries.delete(entries.keys().next().value!);
    const html = Promise.resolve().then(render).then(node => renderToString(node));
    const entry: CacheEntry = { html, expires: now + ttlMs };
    entries.set(key, entry);
    try {
      const result = await html;
      // Release the pending promise and any request context attached to it.
      entry.html = result;
      entry.expires = Date.now() + ttlMs;
      return response(result);
    } catch (error) {
      // Invalidation, expiry or eviction may already have installed a newer render.
      if (entries.get(key) === entry) entries.delete(key);
      throw error;
    }
  }

  return { get, delete: (key: string) => entries.delete(key), clear: () => entries.clear() };
}
