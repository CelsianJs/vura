/**
 * The one `cookie` request-header parser, with no dependencies.
 *
 * `cookieSession`, `readSession`, middleware's `ctx.cookies` and the action
 * CSRF check all read cookies through it, so they agree on every header
 * shape. It matches `@celsian/core`'s `parseCookies` (held to it by
 * `test/signed-cookie.test.ts`), so a Vura page and a Celsian route agree too:
 * the first of two same-named cookies wins (RFC 6265), a malformed
 * percent-escape keeps the raw value, and a pair with no `=` or an empty name
 * is skipped.
 */

/** Keys a cookie jar must never carry onto an object. */
const BLOCKED_COOKIE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Parse a `cookie` header into a null-prototype record. */
export function parseCookieHeader(header: string | null | undefined): Record<string, string> {
  const cookies: Record<string, string> = Object.create(null);
  if (!header) return cookies;
  for (const pair of header.split(';')) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    if (!key || BLOCKED_COOKIE_KEYS.has(key) || key in cookies) continue;
    try {
      cookies[key] = decodeURIComponent(value);
    } catch {
      // A malformed percent-escape is one bad cookie, not a bad request.
      cookies[key] = value;
    }
  }
  return cookies;
}

/**
 * Request headers as the runtimes hand them over: a WinterCG `Headers` (Node
 * server, Workers, Celsian), or a plain lower-cased record (the Lambda event
 * shim and Node's `IncomingHttpHeaders`).
 */
export type HeadersLike =
  | { get(name: string): string | null }
  | Record<string, string | string[] | undefined>;

function isHeadersObject(headers: HeadersLike): headers is { get(name: string): string | null } {
  return typeof headers.get === 'function';
}

/** The `cookie` header from either header shape, or `''` when there is none. */
export function readCookieFromHeaders(headers: HeadersLike | null | undefined): string {
  if (!headers) return '';
  if (isHeadersObject(headers)) return headers.get('cookie') ?? '';
  const value = headers['cookie'];
  return Array.isArray(value) ? value.join('; ') : (value ?? '');
}
