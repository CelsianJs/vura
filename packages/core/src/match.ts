/**
 * Route Matching — shared pattern matching for dev server and vite plugin.
 *
 * Compiles URL patterns (e.g. /api/users/:id) into regexes and matches
 * incoming requests against them. Handles :params, * wildcards, and
 * proper escaping of regex-special characters.
 *
 * Supports both API routes and page routes to avoid duplication
 * across dev.ts, vite-plugin, and build.ts.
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

  for (const { regex } of compiled) {
    if (regex.test(pathname)) return true;
  }
  return false;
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

  for (const { page, regex, paramNames } of compiled) {
    const match = pathname.match(regex);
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
