/**
 * Route matching for API and page routes, shared by the production server,
 * `vura dev`, the Vite plugin and the adapters' page lookup, so all of them
 * pick the same route.
 *
 * Compiles URL patterns (e.g. /api/users/:id) into regexes and matches
 * incoming requests against them. Handles :params, * wildcards, and
 * proper escaping of regex-special characters.
 */

import type { ApiRoute, PageRoute } from './manifest.js';

// ─── Types ───

export interface CompiledRoute {
  route: ApiRoute;
  regex: RegExp;
  paramNames: string[];
}

export interface RouteMatch {
  route: ApiRoute;
  params: Record<string, string>;
}

export interface CompiledPageRoute {
  page: PageRoute;
  regex: RegExp;
  paramNames: string[];
}

export interface PageRouteMatch {
  page: PageRoute;
  params: Record<string, string>;
}

// ─── Compile a URL pattern into a regex ───

function compilePattern(pattern: string): { regex: RegExp; paramNames: string[] } {
  const paramNames: string[] = [];
  let regexStr = '';
  let i = 0;

  while (i < pattern.length) {
    if (pattern[i] === ':' && i > 0 && pattern[i - 1] === '/') {
      // :param — capture until next /
      let name = '';
      i++; // skip ':'
      while (i < pattern.length && /[a-zA-Z0-9_]/.test(pattern[i])) {
        name += pattern[i];
        i++;
      }
      paramNames.push(name);
      regexStr += '([^/]+)';
    } else if (pattern[i] === '*') {
      // Named or anonymous wildcard — capture rest of path
      let name = '';
      i++;
      while (i < pattern.length && /[a-zA-Z0-9_]/.test(pattern[i])) {
        name += pattern[i];
        i++;
      }
      paramNames.push(name || '*');
      regexStr += '(.*)';
    } else {
      // Escape regex-special characters
      const ch = pattern[i];
      if ('.+?^${}()|[]\\'.includes(ch)) {
        regexStr += '\\' + ch;
      } else {
        regexStr += ch;
      }
      i++;
    }
  }

  return {
    regex: new RegExp(`^${regexStr}$`),
    paramNames,
  };
}

/** API route matching and param decoding for self-contained functions and Workers. */
export const ROUTE_PARAMS_SOURCE: string = `function compileRoutePattern(pattern) {
  const paramNames = [];
  const source = pattern.replace(/\\/:(\\w*)|\\*(\\w*)|[.+?^\${}()|[\\]\\\\]/g, (token, param, rest) => {
    if (param !== undefined) { paramNames.push(param); return '/([^/]+)'; }
    if (rest !== undefined) { paramNames.push(rest || '*'); return '(.*)'; }
    return '\\\\' + token;
  });
  return { regex: new RegExp('^' + source + '$'), paramNames };
}
function matchRoutePath(regex, pathname) {
  if (pathname.length > 1 && pathname.endsWith('/') && pathname.at(-2) !== '/') {
    // Prefer the normalized capture. Fall back for patterns that require the slash.
    return regex.exec(pathname.slice(0, -1)) ?? regex.exec(pathname);
  }
  return regex.exec(pathname);
}
function routeParamsFromMatch(paramNames, match) {
  const params = {};
  for (let i = 0; i < paramNames.length; i++) {
    try { params[paramNames[i]] = decodeURIComponent(match[i + 1]); } catch { return null; }
  }
  return params;
}
const MALFORMED_URI_BODY = '{"error":"Malformed URI in path","statusCode":400,"code":"MALFORMED_URI"}';`;

// ─── Rank ───

/**
 * A route's rank, lower first, computed the way what-router's `specificity`
 * (what-router/src/match.js) ranks the production server's page routes:
 * fewer params first, and a catch-all after every other route. Of two
 * catch-alls, the one whose segments before its rest say more comes first,
 * a static segment counting 10 and a param 3. Routes of equal rank keep the
 * order they are listed in (Array#sort is stable).
 *
 * Without it a first match in directory order lets `[id].tsx` shadow a
 * concrete sibling such as `item-03.tsx`, because `[` sorts before letters.
 */
function rank(pattern: string): number {
  let params = 0;
  let statics = 0;
  let catchAll = false;
  for (const segment of pattern.split('/')) {
    if (!segment) continue;
    if (segment[0] === '*') {
      catchAll = true;
      params++;
    } else if (segment[0] === ':') {
      params++;
    } else {
      statics++;
    }
  }
  return catchAll ? 1e6 - 10 * statics - 3 * (params - 1) : params;
}

function byRank<T>(items: T[], pattern: (item: T) => string): T[] {
  return items
    .map((item) => ({ item, rank: rank(pattern(item)) }))
    .sort((a, b) => a.rank - b.rank)
    .map(({ item }) => item);
}

// ─── Compile all routes at once ───

/** Compiled most specific first, so a first match is the best match. */
export function compileRoutes(routes: ApiRoute[]): CompiledRoute[] {
  return byRank(routes, (route) => route.urlPattern).map((route) => {
    const { regex, paramNames } = compilePattern(route.urlPattern);
    return { route, regex, paramNames };
  });
}

// Celsian accepts one terminal slash. Keep root and repeated slashes intact.
function withoutTrailingSlash(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith('/') && pathname.at(-2) !== '/'
    ? pathname.slice(0, -1) : pathname;
}

// ─── API Path Existence Check (method-agnostic) ───

/**
 * Returns true if ANY compiled API route's URL pattern matches pathname,
 * regardless of HTTP method. Used by dev middlewares to distinguish an
 * intentional handler 404 (route exists, handler returned 404) from a
 * "no such route" 404 (celsian's default when nothing matches).
 */
export function matchApiPath(
  routes: ApiRoute[] | CompiledRoute[],
  pathname: string,
): boolean {
  const compiled: CompiledRoute[] =
    routes.length > 0 && 'regex' in routes[0]
      ? (routes as CompiledRoute[])
      : compileRoutes(routes as ApiRoute[]);

  const path = withoutTrailingSlash(pathname);
  for (const { regex } of compiled) {
    if (regex.test(path) || (path !== pathname && regex.test(pathname))) return true;
  }
  return false;
}

const UNSAFE_HOST_RE = /[\s\x00-\x1f\x7f/\\@?#]/;
const ABSOLUTE_TARGET_RE = /^https?:\/\//i;

/**
 * Parse an incoming HTTP request target and Host header safely.
 * Accepts origin-form targets, RFC 9112 absolute-form targets matching Host,
 * and `OPTIONS *`. Returns null on a malformed Host header, host mismatch,
 * or protocol-relative / foreign-origin target (such as `//evil.com/...`).
 */
export function parseIncomingUrl(
  rawUrl: string | undefined,
  hostHeader: string | string[] | undefined,
  method?: string,
): URL | null {
  const rawHost = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  const host = rawHost === undefined ? 'localhost' : rawHost.trim();
  if (!host || UNSAFE_HOST_RE.test(host)) return null;
  const target = rawUrl === undefined || rawUrl === '' ? '/' : rawUrl;
  try {
    const base = new URL(`http://${host}`);
    if (base.username || base.password || base.pathname !== '/' || base.search || base.hash) return null;
    if (target === '*') return method?.toUpperCase() === 'OPTIONS' ? base : null;
    if (ABSOLUTE_TARGET_RE.test(target)) {
      const abs = new URL(target);
      if (abs.username || abs.password) return null;
      const expected = abs.protocol === 'http:' ? base : new URL(`${abs.protocol}//${host}`);
      if (abs.origin !== expected.origin) return null;
      base.pathname = abs.pathname;
      base.search = abs.search;
      return base;
    }
    if (!target.startsWith('/') || target.startsWith('//') || target.startsWith('/\\')) return null;
    const url = new URL(target, base);
    return url.origin === base.origin ? url : null;
  } catch {
    return null;
  }
}

// ─── Page Route Matching ───

/**
 * Compile page routes into regex-based matchers, most specific first.
 * Shared by dev.ts, the vite plugin, the adapters' page lookup and the
 * production streaming path, so all of them pick the page the production
 * server picks.
 */
export function compilePageRoutes(pages: PageRoute[]): CompiledPageRoute[] {
  return byRank(pages, (page) => page.urlPattern).map((page) => {
    const { regex, paramNames } = compilePattern(page.urlPattern);
    return { page, regex, paramNames };
  });
}

/**
 * Match a pathname against compiled page routes.
 */
export function matchPageRoute(
  pages: PageRoute[] | CompiledPageRoute[],
  pathname: string,
): PageRouteMatch | null {
  const compiled: CompiledPageRoute[] =
    pages.length > 0 && 'regex' in pages[0]
      ? (pages as CompiledPageRoute[])
      : compilePageRoutes(pages as PageRoute[]);

  const path = withoutTrailingSlash(pathname);
  for (const { page, regex, paramNames } of compiled) {
    // The raw path still matches an explicit slash, including an empty catch-all.
    const match = path.match(regex) ?? (path === pathname ? null : pathname.match(regex));
    if (match) {
      const params: Record<string, string> = {};
      for (let i = 0; i < paramNames.length; i++) {
        try { params[paramNames[i]] = decodeURIComponent(match[i + 1]); } catch { params[paramNames[i]] = match[i + 1]; }
      }
      return { page, params };
    }
  }

  return null;
}

/**
 * A request's query string as every target hands it to routes, pages and
 * middleware: a key that appears once maps to its value, a repeated key to
 * every value in order. The Node server's router (Celsian) answers the same
 * way, so the function, Lambda and Cloudflare entries run the same function
 * as source text (`QUERY_FROM_URL_SOURCE`). `__proto__`, `constructor` and
 * `prototype` are dropped there, so they are dropped here too.
 */
export function queryFromUrl(url: URL): Record<string, string | string[]> {
  const query: Record<string, string | string[]> = Object.create(null);
  for (const [key, value] of url.searchParams) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const previous = query[key];
    query[key] = previous === undefined ? value : Array.isArray(previous) ? [...previous, value] : [previous, value];
  }
  return query;
}

/** `queryFromUrl` as JavaScript source, for the generated entries. A test holds the two to the same answers. */
export const QUERY_FROM_URL_SOURCE: string = `function queryFromUrl(url) {
  const query = Object.create(null);
  for (const [key, value] of url.searchParams) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const previous = query[key];
    query[key] = previous === undefined ? value : Array.isArray(previous) ? [...previous, value] : [previous, value];
  }
  return query;
}`;
