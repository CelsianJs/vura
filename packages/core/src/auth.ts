// @celsian/vura-core — Auth helpers: onRequest hook factory for signed cookie sessions (A2.7)
//
// This module has no Node built-ins, and neither has anything it pulls in;
// that is a requirement rather than an accident. `cookieSession` is on the
// runtime-shim allowlist the Cloudflare and Lambda adapters bundle with
// esbuild's `platform: 'neutral'`, where an import of `node:crypto` — or of
// `@celsian/core`, whose package root is a Node HTTP server — does not resolve
// and takes the whole build down with it. The signing and cookie primitives
// live in ./signed-cookie.ts, which explains at length why they are
// synchronous and where the hash comes from. The short version is that the
// commit seam below is a Proxy trap, and a Proxy trap cannot await Web Crypto.
//
// `jwt` and `createJWTGuard` are re-exported from ./auth-jwt.ts, not from here.
// They come from `@celsian/jwt`, which imports `@celsian/core`, so anything
// importing them inherits that Node dependency; keeping them in a separate
// module is what lets `cookieSession` be bundled for a Worker without them.
//
// Persistence mechanism — dual seam (synchronous HMAC, see ./signed-cookie.ts):
//
//   SEAM 1 — Proxy on reply.headers (covers celsian's auto-serialize plain-object/string paths):
//     app.ts:856-868 builds the response by spreading reply.headers:
//       { "content-type": ..., ...reply.headers }
//     We override reply.headers to return a Proxy of the underlying headers dict.
//     The Proxy's ownKeys/getOwnPropertyDescriptor/get traps inject 'set-cookie' iff
//     session changed vs the onRequest snapshot — computed synchronously via signPayload.
//     Refs: app.ts:856-868 (auto-serialize spread), reply.ts:48-50 (reply.headers getter)
//
//   SEAM 2 — Synchronous method wrapping (covers reply.json / reply.html / reply.send):
//     reply.ts:70-116 spreads the closure-private `headers` variable directly (not reply.headers),
//     so the Proxy above is bypassed. We wrap the three methods to call reply.header('set-cookie')
//     before delegating, writing the cookie into the inner headers dict so it lands in the spread.
//     Refs: reply.ts:70-116 (send/html/json), reply.ts:64-67 (reply.header writes inner dict)
//
//   Covered paths: plain-object return, string return, reply.json, reply.html, reply.send.
//   Node's Celsian >=0.6.6 also merges reply headers into a raw Response return,
//   so the Proxy commits its session cookie there. Adapter reply shims are a
//   separate contract: use the tested reply helpers for portable cookie writes.

import { parseCookieHeader, readCookieFromHeaders, type HeadersLike } from './cookie-header.js';
import {
  copySessionData,
  encodePayload,
  serializeSessionCookie,
  signPayload,
  verifySessionCookie,
  type SessionData,
} from './signed-cookie.js';
// Type-only, so esbuild erases it before it can be resolved. The runtime shape
// is identical to SessionCookieOptions in ./signed-cookie.ts; the alias is kept
// so the published `CookieSessionOpts.cookie` type does not change.
import type { CookieOptions } from '@celsian/core';

// ─── Public types ───────────────────────────────────────────────────────────

export interface CookieSessionOpts {
  /**
   * HMAC-SHA-256 signing secret. Must be ≥ 32 characters.
   * Throws synchronously at factory call if too short.
   */
  secret: string;
  /**
   * Cookie name. Default: 'vura_session'.
   * Sessions are signed (not encrypted) — keep payloads small (< 4 KB).
   * No expiry by default; valid until secret rotation. Pass cookie.maxAge for expiry.
   */
  cookieName?: string;
  /** Cookie attributes merged over { httpOnly: true, sameSite: 'lax', path: '/' }. */
  cookie?: CookieOptions;
}

/**
 * What the hook reads from a request, and the `session` it adds. A
 * `CelsianRequest` is one, and so are the Lambda and Cloudflare request shims.
 */
export interface SessionRequest {
  headers: HeadersLike;
  session?: unknown;
}

/**
 * The reply surface the hook commits the cookie through. A `CelsianReply` is
 * one. `headers` and the three senders are optional because an adapter's reply
 * shim may lack them; see the seams below.
 */
export interface SessionReply {
  headers?: Record<string, string>;
  header(name: string, value: string): unknown;
  json?(body: unknown): unknown;
  html?(content: string): unknown;
  send?(body: unknown): unknown;
}

// ─── Constants ──────────────────────────────────────────────────────────────

const DEFAULT_COOKIE_NAME = 'vura_session';
const MIN_SECRET_LEN = 32;
const MAX_COOKIE_BYTES = 4096;

function assertSecret(fn: string, secret: string): void {
  if (secret.length < MIN_SECRET_LEN) {
    throw new Error(
      `[vura ${fn}] secret must be at least ${MIN_SECRET_LEN} characters ` +
      `(got ${secret.length}). Generate with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`,
    );
  }
}

// ─── readSession ───────────────────────────────────────────────────────────

/** What `readSession` needs: the same secret and cookie name `cookieSession` was given. */
export interface ReadSessionOpts {
  secret: string;
  cookieName?: string;
}

/**
 * Read the verified session `cookieSession` wrote, from anywhere that has the
 * request: `src/middleware.ts`, a page or layout loader, an API route. A
 * server action receives no request, so it cannot call this. Returns the session data, or `null` when there is no session cookie
 * or it does not verify (forged, tampered with, unsigned, signed under another
 * secret, oversized).
 *
 * Pass the same options object you give `cookieSession`, so the secret and the
 * cookie name cannot drift apart. `request` may be absent so a `static` page's
 * loader, which runs at build time with no request, reads as signed out.
 *
 * A loader that calls this reads `ctx.request`, which makes that render
 * private: it is sent with `Cache-Control: private, no-store` and never stored
 * in the ISR cache, so one visitor's session cannot be served to another.
 *
 * @example
 * ```ts
 * // src/middleware.ts
 * import { readSession, type MiddlewareContext } from '@celsian/vura-core';
 * import { session } from './session.js';
 *
 * export const config = { matcher: ['/account/:path*'] };
 * export default function middleware(ctx: MiddlewareContext) {
 *   if (!readSession(ctx.request, session)) return ctx.redirect('/login');
 * }
 * ```
 */
export function readSession(
  request: { headers: HeadersLike } | null | undefined,
  opts: ReadSessionOpts,
): SessionData | null {
  assertSecret('readSession', opts.secret);
  if (!request) return null;
  const cookies = parseCookieHeader(readCookieFromHeaders(request.headers));
  return verifySessionCookie(opts.secret, cookies[opts.cookieName ?? DEFAULT_COOKIE_NAME]);
}

// ─── cookieSession ─────────────────────────────────────────────────────────

/**
 * Returns a celsian onRequest hook that populates `req.session` with a signed,
 * auto-persisted cookie session.
 *
 * @example
 * ```ts
 * app.addHook('onRequest', cookieSession({ secret: process.env.SESSION_SECRET! }));
 *
 * app.post('/login', (req, reply) => {
 *   (req.session as SessionData).user = 'kirby';
 *   return reply.json({ ok: true });  // Set-Cookie emitted automatically
 * });
 *
 * // Plain-object return also works:
 * app.get('/status', (req) => {
 *   (req.session as SessionData).visited = true;
 *   return { ok: true };  // Set-Cookie emitted automatically
 * });
 * ```
 *
 * The session is committed automatically when the response is built by celsian,
 * covering plain-object returns, string returns, and explicit reply.json/html/send calls.
 * No Set-Cookie is emitted for unchanged sessions.
 *
 * **Limitation**: handlers that return a raw `new Response(...)` object bypass celsian's
 * header-merging path; Set-Cookie is NOT emitted in that case.
 *
 * No expiry by default — valid until secret rotation. Pass `cookie.maxAge` for expiry.
 * Keep session data small (< 4 KB total).
 */
export function cookieSession(opts: CookieSessionOpts): (req: SessionRequest, reply: SessionReply) => void {
  const { secret, cookieName = DEFAULT_COOKIE_NAME } = opts;
  assertSecret('cookieSession', secret);

  const cookieOpts: CookieOptions = { httpOnly: true, sameSite: 'lax', path: '/', ...opts.cookie };

  return function cookieSessionHook(req: SessionRequest, reply: SessionReply): void {
    // ── Parse incoming session cookie ─────────────────────────────────────
    // A missing, forged or tampered cookie is a fresh session, never an error.
    const cookies = parseCookieHeader(readCookieFromHeaders(req.headers));
    const verified = verifySessionCookie(secret, cookies[cookieName]);
    const data: SessionData = verified ?? Object.create(null);
    const originalJson = verified ? JSON.stringify(verified) : '{}';

    req.session = data;

    // ── Synchronous commit helper ─────────────────────────────────────────
    // Computes the serialized Set-Cookie value iff session changed vs snapshot.
    // Strips prototype-poisoning keys before signing (write-side safety).
    function computeSetCookie(): string | undefined {
      const current = JSON.stringify(copySessionData(data));
      if (current === originalJson) return undefined; // unchanged — no Set-Cookie

      const encodedPayload = encodePayload(current);
      const sig = signPayload(secret, encodedPayload);
      const signed = `${encodedPayload}.${sig}`;
      const serialized = serializeSessionCookie(cookieName, signed, cookieOpts);

      if (serialized.length > MAX_COOKIE_BYTES) {
        console.warn(
          `[vura cookieSession] cookie '${cookieName}' is ${serialized.length} bytes (limit: ${MAX_COOKIE_BYTES}). ` +
          `Keep sessions small.`,
        );
      }

      return serialized;
    }

    // ── SEAM 1: Proxy on reply.headers ────────────────────────────────────
    // Covers the auto-serialize plain-object/string return path (app.ts:856-868)
    // which spreads reply.headers to build the Response. The Proxy injects
    // 'set-cookie' into ownKeys/get only when the session has changed, so
    // unchanged sessions emit no header.
    //
    // Override the reply.headers instance property so it returns the Proxy
    // instead of the inner closure dict (reply.ts:48-50).
    //
    // A reply without a `headers` record gets seam 2 only. Vura's own three
    // generated entries (Cloudflare, Lambda, core's dist/functions/) all expose
    // one and are held to it by their adapter tests — they did not, which is
    // how `new Proxy(undefined, ...)` came to be the first thing this hook did
    // on a Worker, throwing before any handler ran. The guard is for a
    // hand-rolled reply from outside Vura: losing the plain-object commit path
    // is bad, and taking down every request in the app's authorization hook is
    // worse.
    const innerHeaders = reply.headers && typeof reply.headers === 'object' ? reply.headers : undefined;

    if (innerHeaders) installHeaderProxy(innerHeaders);

    function installHeaderProxy(headers: Record<string, string>): void {
      const headersProxy = new Proxy(headers, {
        ownKeys(target) {
          const keys = Reflect.ownKeys(target);
          const sc = computeSetCookie();
          if (sc !== undefined && !keys.includes('set-cookie')) {
            keys.push('set-cookie');
          }
          return keys;
        },

        has(target, key) {
          if (key === 'set-cookie') return computeSetCookie() !== undefined;
          return Reflect.has(target, key);
        },

        get(target, key, receiver) {
          if (key === 'set-cookie') return computeSetCookie();
          return Reflect.get(target, key, receiver);
        },

        getOwnPropertyDescriptor(target, key) {
          if (key === 'set-cookie') {
            const sc = computeSetCookie();
            if (sc === undefined) return undefined;
            return { value: sc, enumerable: true, configurable: true, writable: true };
          }
          return Reflect.getOwnPropertyDescriptor(target, key);
        },

        set(target, key, value, receiver) {
          return Reflect.set(target, key, value, receiver);
        },

        deleteProperty(target, key) {
          return Reflect.deleteProperty(target, key);
        },
      });

      Object.defineProperty(reply, 'headers', {
        get() { return headersProxy; },
        configurable: true,
        enumerable: true,
      });
    }

    // ── SEAM 2: Synchronous method wrapping ───────────────────────────────
    // reply.json/html/send spread the closure-private `headers` variable directly
    // (reply.ts:70-116), bypassing reply.headers and the Proxy above. We wrap each
    // method to call reply.header('set-cookie', ...) before delegating, so the
    // cookie value lands in the inner headers dict before the spread fires.
    // Signing is synchronous on every runtime (see ./signed-cookie.ts), so the
    // wrappers are fully sync — no async/await, no change to the return type.
    function commitToReplyHeader(): void {
      const sc = computeSetCookie();
      if (sc !== undefined) reply.header('set-cookie', sc);
    }

    const origJson = reply.json?.bind(reply);
    if (origJson) {
      reply.json = (body: unknown) => { commitToReplyHeader(); return origJson(body); };
    }

    const origHtml = reply.html?.bind(reply);
    if (origHtml) {
      reply.html = (content: string) => { commitToReplyHeader(); return origHtml(content); };
    }

    const origSend = reply.send?.bind(reply);
    if (origSend) {
      reply.send = (body: unknown) => { commitToReplyHeader(); return origSend(body); };
    }
  };
}
