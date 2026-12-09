/**
 * Vura middleware — one function that runs before a request reaches anything.
 *
 * Vura already had lifecycle hooks (`src/api/_hooks.ts`), and they only ever
 * ran for API routes: verified by execution, an `onRequest` hook fires for
 * `/api/hello` and does not fire for a server-rendered page or a static one.
 * So there was nowhere to put the most ordinary requirement there is, an auth
 * guard that redirects an unauthenticated visitor away from `/dashboard`
 * before it renders.
 *
 * The contract is deliberately small:
 *
 *   src/middleware.ts
 *     export const config = { matcher: ['/dashboard/:path*'] };  // optional
 *     export default function middleware(ctx) {
 *       if (!readSession(ctx.request, session)?.userId) return ctx.redirect('/login');
 *       ctx.headers.set('x-request-id', crypto.randomUUID());
 *     }
 *
 * Return a `Response` and it is the answer: nothing else runs. Return nothing
 * and the request carries on, with anything set on `ctx.headers` merged onto
 * whatever the route eventually produces.
 *
 * A note for anyone hosting this runtime somewhere other than the Node server:
 * apply `ctx.headers` to the host's response object, not to the `Response` a
 * route returns. A Celsian `reply.json()` stashes a snapshot of its headers on
 * the Response under `Symbol.for('celsian.fastResponse')`, and the Node writer
 * uses that snapshot, so a header added to `response.headers` afterwards is
 * silently dropped. This was found by a test that expected the header on an API
 * response and got null.
 */

import { parseCookieHeader } from '../cookie-header.js';
import { queryFromUrl } from '../match.js';

// ─── Types ───

/** The subset of a cookie jar middleware needs: read-only, parsed once. */
export interface MiddlewareCookies {
  get(name: string): string | undefined;
  has(name: string): boolean;
}

export interface MiddlewareContext {
  /** The incoming request, untouched. */
  request: Request;
  /** Parsed URL of the request. */
  url: URL;
  /** `url.pathname`, hoisted because it is what most middleware branches on. */
  pathname: string;
  /** Named segments captured by the matcher that let this request through. */
  params: Record<string, string>;
  /** Parsed query string. Repeated keys become arrays, as in loaders. */
  query: Record<string, string | string[]>;
  /** Request cookies, parsed from the `cookie` header. */
  cookies: MiddlewareCookies;
  /**
   * Headers to merge onto the eventual response. Set here rather than returned
   * so a middleware can add a request id or a security header without having
   * to short-circuit the request to do it.
   */
  headers: Headers;
  /** Build a redirect response. `return ctx.redirect('/login')` to send it. */
  redirect(to: string, status?: number): Response;
  /** Build a plain response. `return ctx.deny()` for a 403 with no body. */
  deny(status?: number, body?: string): Response;
}

export type MiddlewareHandler = (
  ctx: MiddlewareContext,
) => Response | void | Promise<Response | void>;

export interface MiddlewareConfig {
  /**
   * Paths this middleware runs for. Omit to run for every request.
   *
   * Supported shapes, matched against the pathname:
   *   '/admin'            exact
   *   '/team/:id'         one named segment
   *   '/dashboard/:path*' a named catch-all, `params.path` is the rest
   *   '/assets/*'         an anonymous catch-all
   */
  matcher?: string | string[];
}

export interface MiddlewareModule {
  default?: MiddlewareHandler;
  middleware?: MiddlewareHandler;
  config?: MiddlewareConfig;
}

/** Result of running middleware for one request. */
export interface MiddlewareResult {
  matched?: boolean;
  /** A response to send instead of routing the request. */
  response?: Response;
  /** Headers to merge onto whatever the route produces. */
  headers?: Headers;
}

// ─── Matcher ───

/**
 * Paths middleware never sees. These are the framework's own control surfaces:
 * the ISR revalidation webhook and the task admin API. Letting a project's auth
 * guard 401 its own cache purges would be a debugging nightmare, and neither
 * path is part of the application's routing.
 */
export const INTERNAL_PREFIXES = ['/__vura/', '/__tasks'];

interface CompiledMatcher {
  regex: RegExp;
  names: string[];
}

/**
 * Compile one matcher pattern to a regex plus the names it captures.
 *
 * Written here rather than reusing the page router because middleware matches
 * a raw pathname before any route is resolved: there may be no route at all.
 */
export function compileMatcher(pattern: string): CompiledMatcher {
  const names: string[] = [];
  let source = '^';

  for (const rawSegment of pattern.split('/')) {
    if (rawSegment === '') continue;
    source += '/';

    if (rawSegment === '*') {
      // anonymous catch-all: the rest of the path, if any
      source += '.*';
      continue;
    }

    const catchAll = /^:([A-Za-z0-9_]+)\*$/.exec(rawSegment);
    if (catchAll) {
      names.push(catchAll[1]!);
      source += '(.*)';
      continue;
    }

    const param = /^:([A-Za-z0-9_]+)$/.exec(rawSegment);
    if (param) {
      names.push(param[1]!);
      source += '([^/]+)';
      continue;
    }

    source += rawSegment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // A pattern ending in a catch-all also matches the bare prefix:
  // '/dashboard/:path*' matches '/dashboard' as well as '/dashboard/a/b'.
  if (source.endsWith('(.*)')) source = `${source.slice(0, -'/(.*)'.length)}(?:/(.*))?`;
  else if (source.endsWith('.*')) source = `${source.slice(0, -'/.*'.length)}(?:/.*)?`;

  return { regex: new RegExp(`${source}/?$`), names };
}

function matchAny(
  matchers: CompiledMatcher[],
  pathname: string,
): { matched: boolean; params: Record<string, string> } {
  if (matchers.length === 0) return { matched: true, params: {} };
  for (const m of matchers) {
    const hit = m.regex.exec(pathname);
    if (!hit) continue;
    const params: Record<string, string> = {};
    m.names.forEach((name, i) => {
      const value = hit[i + 1];
      if (value !== undefined) params[name] = value;
    });
    return { matched: true, params };
  }
  return { matched: false, params: {} };
}

// ─── Context ───

/** Parse a `cookie` header into a read-only jar. */
export function parseCookies(header: string | null): MiddlewareCookies {
  const jar = parseCookieHeader(header);
  return {
    get: (name) => jar[name],
    has: (name) => name in jar,
  };
}

// ─── Runner ───

export interface MiddlewareRunner {
  /** Whether a usable middleware was found in the module. */
  readonly enabled: boolean;
  run(request: Request, url?: URL): Promise<MiddlewareResult>;
}

/**
 * Build a runner from a loaded `src/middleware.ts` module.
 *
 * A module with no handler produces a disabled runner rather than an error, so
 * a project that deletes its middleware but leaves the file behind keeps
 * working.
 */
export function createMiddlewareRunner(mod: MiddlewareModule | null | undefined): MiddlewareRunner {
  const handler = typeof mod?.default === 'function'
    ? mod.default
    : typeof mod?.middleware === 'function'
      ? mod.middleware
      : null;

  if (!handler) {
    return { enabled: false, run: async () => ({}) };
  }

  const rawMatcher = mod?.config?.matcher;
  const patterns = rawMatcher === undefined
    ? []
    : Array.isArray(rawMatcher)
      ? rawMatcher
      : [rawMatcher];
  const matchers = patterns.map(compileMatcher);

  return {
    enabled: true,
    async run(request: Request, url?: URL): Promise<MiddlewareResult> {
      const parsed = url ?? new URL(request.url);
      const pathname = parsed.pathname;

      if (INTERNAL_PREFIXES.some((prefix) => pathname.startsWith(prefix))) return {};

      const { matched, params } = matchAny(matchers, pathname);
      if (!matched) return {};

      const headers = new Headers();
      const ctx: MiddlewareContext = {
        request,
        url: parsed,
        pathname,
        params,
        query: queryFromUrl(parsed),
        cookies: parseCookies(request.headers.get('cookie')),
        headers,
        redirect(to: string, status = 307) {
          const res = new Response(null, { status, headers: { location: to } });
          for (const [k, v] of headers) res.headers.set(k, v);
          return res;
        },
        deny(status = 403, body = '') {
          const res = new Response(body, { status });
          for (const [k, v] of headers) res.headers.set(k, v);
          return res;
        },
      };

      const result = await handler(ctx);
      if (result instanceof Response) return { matched: true, response: result };
      return { matched: true, headers };
    },
  };
}

// ─── Web Response hosts ───

/**
 * The Node server's answer to an error nothing else caught, middleware's
 * included: a 500 with a JSON body, never cached. A Worker that let the error
 * escape would answer with its platform's own error page instead.
 */
export function internalErrorResponse(error: unknown): Response {
  console.error('[vura] unhandled request error:', error);
  return new Response(JSON.stringify({ error: 'Internal Server Error' }), {
    status: 500,
    headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' },
  });
}

/**
 * Run middleware in front of `next` for a host that answers with a Web
 * `Response`: the page and API functions `vura build` emits. The Node server's
 * rules: a Response from middleware is the answer; otherwise its headers go
 * onto the route's response wherever the route did not set the same header;
 * and a request the matcher let through is answered `private, no-store`, the
 * middleware's own response included. Default security headers are the
 * caller's to add afterwards, so middleware's value for one wins, as on Node.
 */
export async function respondWithMiddleware(
  runner: MiddlewareRunner,
  request: Request,
  next: (request: Request) => Response | Promise<Response>,
): Promise<Response> {
  if (!runner.enabled) return next(request);
  const outcome = await runner.run(request);
  const response = outcome.response ?? await next(request);
  const extra = outcome.response ? undefined : outcome.headers;
  if (outcome.matched !== true && !extra) return response;
  // Copied rather than edited: a Response.redirect() or fetch() answer has
  // immutable headers.
  const headers = new Headers(response.headers);
  if (extra) {
    for (const [name, value] of extra) {
      if (name !== 'set-cookie' && !headers.has(name)) headers.set(name, value);
    }
    if (!headers.has('set-cookie')) for (const cookie of extra.getSetCookie()) headers.append('set-cookie', cookie);
  }
  if (outcome.matched === true) headers.set('cache-control', 'private, no-store');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * Middleware's decision for a request an edge will answer from static
 * storage, where no Vura code runs. `x-vura-middleware: respond` means send
 * this response instead of the file. `next` (a 204) means serve the file,
 * adding these headers where the file's own do not set them, and, with
 * `x-vura-middleware-private: 1`, answer it `cache-control: private, no-store`.
 */
export async function middlewareDecision(runner: MiddlewareRunner, request: Request): Promise<Response> {
  let outcome: MiddlewareResult;
  try {
    outcome = runner.enabled ? await runner.run(request) : {};
  } catch (error) {
    outcome = { response: internalErrorResponse(error) };
  }
  if (outcome.response) {
    const headers = new Headers(outcome.response.headers);
    headers.set('x-vura-middleware', 'respond');
    if (outcome.matched === true) headers.set('cache-control', 'private, no-store');
    return new Response(outcome.response.body, { status: outcome.response.status, statusText: outcome.response.statusText, headers });
  }
  const headers = new Headers(outcome.headers);
  headers.set('x-vura-middleware', 'next');
  if (outcome.matched === true) headers.set('x-vura-middleware-private', '1');
  return new Response(null, { status: 204, headers });
}
