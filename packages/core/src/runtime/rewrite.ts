/** A middleware instruction, never an HTTP header a client could forge. */
export interface MiddlewareRewrite {
  readonly rewrite: string | URL;
}

// The page handler and middleware can be in different bundles. Track only
// live Request objects, never a client-supplied header or a URL cache key.
const rewrittenKey = Symbol.for('vura.rewrittenRequests');
const registry = globalThis as typeof globalThis & { [rewrittenKey]?: WeakSet<Request> };
const rewritten = registry[rewrittenKey] ??= new WeakSet<Request>();

export function isRewrittenRequest(request: Request): boolean {
  return rewritten.has(request);
}

/** Resolve against the actual Request, not middleware's mutable ctx.url. */
export function rewriteTarget(request: Request, to: string | URL): URL | null {
  const raw = String(to);
  if (!/^(?:\/(?!\/)|https?:\/\/)/i.test(raw) || /[\\#\x00-\x1f\x7f]/.test(raw)) return null;
  const path = raw.split('?', 1)[0]!;
  if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(path)) return null;
  try {
    const from = new URL(request.url);
    const target = new URL(raw, from);
    if (target.origin !== from.origin || target.username || target.password) return null;
    // The router compares URL paths, but static serving decodes them. Reject
    // ambiguous spellings (/%61dmin, encoded separators, nested escapes)
    // instead of checking one spelling and opening a different file.
    const decoded = decodeURIComponent(target.pathname);
    if (/^\/(?:__|@|_then(?:\/|$)|_vura(?:\/|$))|\/\/|[%\\?#\x00-\x1f\x7f]|\/index\.html\/?$/i.test(decoded)) return null;
    const canonical = new URL(target);
    canonical.pathname = decoded;
    if (canonical.pathname !== target.pathname.replace(/%[\da-f]{2}/gi, escape => escape.toUpperCase())) return null;
    if (canonical.pathname !== '/') canonical.pathname = canonical.pathname.replace(/\/$/, '');
    // An explicit query replaces the old one. A bare '?' clears it.
    canonical.search = raw.includes('?') ? target.search : from.search;
    return canonical;
  } catch {
    return null;
  }
}

export function rewriteRequest(request: Request, target: URL): Request {
  // Reuse the stream, signal, method and request headers. No fetch, buffering
  // or redirect, even when the destination is another API route.
  const next = new Request(target, request);
  rewritten.add(next);
  return next;
}

export function rewriteError(status: 400 | 501 | 508): Response {
  const message = status === 400 ? 'Invalid rewrite destination'
    : status === 508 ? 'Rewrite loop' : 'Rewrite unavailable on this host';
  return new Response(message, { status, headers: { 'cache-control': 'private, no-store' } });
}
