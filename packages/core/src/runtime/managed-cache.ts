/**
 * Managed pages use the deployment-scoped storage broker. The edge, never
 * application input, identifies the deployment; the Worker gets no bucket.
 * Read the generation BEFORE rendering. An invalidation racing an older
 * renderer makes its eventual write unreachable, even in a different isolate.
 */
import type { CacheEngineLike } from 'what-framework/server';

const ORIGIN = 'https://vura-next-cache.internal';
const MAX_BYTES = 1024 * 1024;
const encoder = new TextEncoder();
type Transport = (url: string, init?: RequestInit) => Promise<Response>;

async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

function segment(key: string): string {
  // Keys contain only a fixed ASCII prefix and a digest.
  return btoa(key).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function request(send: Transport, path: string, init?: RequestInit): Promise<Response> {
  return send(ORIGIN + path, { ...init, redirect: 'manual', signal: AbortSignal.timeout(3000) });
}

function marker(kind: 'path' | 'tag', value: string) {
  // The router accepts a final slash. Invalidate both spellings together
  // while retaining the exact URL in the HTML key below.
  if (kind === 'path' && value.length > 1) value = value.replace(/\/$/, '');
  return digest(kind + ':' + value).then(hash => 'vura-' + hash);
}

async function invalidate(kind: 'path' | 'tag', value: string, send: Transport): Promise<void> {
  if (typeof value !== 'string' || !value || value.length > 2048) throw new TypeError('Invalid cache ' + kind);
  const key = await marker(kind, value);
  const response = await request(send, '/tags/' + segment(key), { method: 'PUT', body: crypto.randomUUID() });
  await response.body?.cancel();
  if (response.status !== 204) throw new Error('[vura] Shared cache invalidation failed (HTTP ' + response.status + ').');
}

export async function revalidatePath(path: string, options?: { fetch?: Transport }): Promise<void> {
  if (!path.startsWith('/') || path.startsWith('//') || /[?#\\]/.test(path)) throw new TypeError('Expected a local pathname');
  await invalidate('path', new URL(path, 'https://local.invalid').pathname, options?.fetch ?? fetch);
}

export async function revalidateTag(tag: string, options?: { fetch?: Transport }): Promise<void> {
  await invalidate('tag', tag, options?.fetch ?? fetch);
}

async function entryKey(send: Transport, url: URL, tags: string[]): Promise<string> {
  const keys = await Promise.all([marker('path', url.pathname), ...tags.map(tag => marker('tag', tag))]);
  const response = await request(send, '/tags', { method: 'POST', body: JSON.stringify({ keys }) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Page cache not available');
  }
  const { values } = await response.json() as { values: Record<string, unknown> };
  const generations = keys.map(key => {
    const version = values[key];
    if (version !== null && typeof version !== 'string') throw new Error('Invalid cache generation');
    return [key, version];
  });
  return '/inc/' + segment('vura-' + await digest(JSON.stringify([url.origin, url.pathname, generations])));
}

// Conservative first version: block on expiry, never reuse request-bound
// HTML, and never let a storage outage turn a working page into a 500.
export function createManagedCache(send: Transport = fetch, now = Date.now): CacheEngineLike {
  return {
    async handle(match, render) {
      if (!render) throw new Error('[vura] Managed page cache requires a renderer');
      const req = match.request;
      const url = req && new URL(req.url);
      const ttl = match.config?.revalidate;
      const tags = match.config?.tags ?? [];
      const vary = match.config?.vary;
      const headers = (status: string) => ({ 'x-what-cache': status, 'cache-control': 'private, no-store' });
      const eligible = req && url && req.method === 'GET' && !url.search &&
        !req.headers.has('cookie') && !req.headers.has('authorization') && !req.headers.has('range') &&
        (vary == null || (Array.isArray(vary) && !vary.length)) &&
        typeof ttl === 'number' && Number.isFinite(ttl) && ttl > 0 &&
        Array.isArray(tags) && tags.length <= 32 && tags.every(t => typeof t === 'string' && t.length > 0 && t.length <= 256);

      let key: string | undefined;
      if (eligible) {
        try {
          key = await entryKey(send, url, tags);
          const entry = await request(send, key);
          if (entry.status === 200) {
            const result = await entry.json() as { html: string; stored: number };
            const age = now() - result.stored;
            if (typeof result.html === 'string' && age >= 0 && age < ttl * 1000) {
              return { html: result.html, status: 200, headers: headers('HIT') };
            }
          } else {
            await entry.body?.cancel();
            if (entry.status !== 404) key = undefined;
          }
        } catch {
          key = undefined;
        }
      }

      const result = await render(match);
      const extra = result.headers instanceof Headers ? Object.fromEntries(result.headers) : result.headers;
      // Never serialize cookies, redirects, request-dependent data or response
      // metadata that cannot be faithfully restored on a later cache hit.
      if (key && result.status === 200 && !result.private && !result.usedRequestHeaders &&
          !result.partial && (!extra || Object.keys(extra).length === 0) && result.html.length <= MAX_BYTES) {
        const body = encoder.encode(JSON.stringify({ html: result.html, stored: now() }));
        if (body.length <= MAX_BYTES) {
          try {
            const written = await request(send, key, { method: 'PUT', body });
            await written.body?.cancel();
            if (written.status === 204) return { html: result.html, status: 200, headers: headers('MISS') };
          } catch { /* cold render still succeeds */ }
        }
      }
      return { html: result.html, status: result.status, headers: { ...extra, ...headers('BYPASS') } };
    },
  };
}
