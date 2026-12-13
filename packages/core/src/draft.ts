import { parseCookieHeader, readCookieFromHeaders, type HeadersLike } from './cookie-header.js';
import { serializeSessionCookie, signPayload, verifyPayload } from './signed-cookie.js';

export const DRAFT_COOKIE_NAME = '__Host-vura-draft';

export interface DraftOptions {
  /** Dedicated server-side signing key, at least 32 characters. */
  secret: string;
  /** Lifetime in seconds when enabling a preview. Default: one hour. Maximum: one day. */
  maxAge?: number;
}

function assertSecret(secret: string): void {
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new Error('[vura] Draft secret must be at least 32 characters');
  }
}

// Sign the purpose as well as the version and absolute expiry. An ordinary
// session signed with the same key must never double as a preview grant.
function payload(expires: string): string {
  return DRAFT_COOKIE_NAME + ':v1:' + expires;
}

/** Only a verified, unexpired grant authorizes draft reads. A cookie name is not enough. */
export function isDraftMode(
  request: { headers: HeadersLike } | null | undefined,
  { secret }: DraftOptions,
): boolean {
  assertSecret(secret);
  if (!request) return false;
  const raw = parseCookieHeader(readCookieFromHeaders(request.headers))[DRAFT_COOKIE_NAME];
  const match = raw && /^v1\.([1-9]\d{0,15})\.([A-Za-z0-9_-]{43})$/.exec(raw);
  if (!match) return false;
  const [, expires, signature] = match;
  return Number(expires) > Date.now() && verifyPayload(secret, payload(expires), signature);
}

function localLocation(path: string): string {
  // Check again after URL normalization: "/.//host" becomes "//host".
  if (typeof path === 'string' && path.startsWith('/') && !path.startsWith('//') &&
      !/[\\\x00-\x1f\x7f]/.test(path)) {
    const url = new URL(path, 'https://draft.invalid');
    if (!url.pathname.startsWith('//') && !/%(?:2f|5c|0a|0d)/i.test(url.pathname)) {
      return url.pathname + url.search + url.hash;
    }
  }
  throw new TypeError('[vura] Draft redirect must be a local path starting with a single /');
}

function draftResponse(value: string, maxAge: number, path: string): Response {
  return new Response(null, {
    status: 303,
    headers: {
      location: localLocation(path),
      'cache-control': 'private, no-store',
      'set-cookie': serializeSessionCookie(DRAFT_COOKIE_NAME, value, {
        path: '/', httpOnly: true, secure: true, sameSite: 'lax', maxAge,
      }),
    },
  });
}

/** Return this response only after authenticating the editor or CMS preview request. */
export function enableDraft({ secret, maxAge = 3600 }: DraftOptions, redirectTo = '/'): Response {
  assertSecret(secret);
  if (!Number.isInteger(maxAge) || maxAge < 1 || maxAge > 86400) {
    throw new RangeError('[vura] Draft maxAge must be an integer from 1 to 86400 seconds');
  }
  const expires = String(Date.now() + maxAge * 1000);
  const value = 'v1.' + expires + '.' + signPayload(secret, payload(expires));
  return draftResponse(value, maxAge, redirectTo);
}

/** Remove this browser's preview grant, including when the signing key has rotated. */
export function disableDraft(redirectTo = '/'): Response {
  return draftResponse('', 0, redirectTo);
}
