import { describe, it, expect } from 'vitest';
import { matchRoute } from 'what-framework/router';
import { compileRoutes, matchApiPath, compilePageRoutes, matchPageRoute, ROUTE_PARAMS_SOURCE } from '../src/match.js';
import type { ApiRoute, PageRoute } from '../src/manifest.js';
import { fileToUrlPattern } from '../src/manifest.js';

const apiRoutes: ApiRoute[] = [
  { filePath: 'src/api/hello.ts', urlPattern: '/api/hello', methods: ['GET'], kind: 'serverless', config: {} },
  { filePath: 'src/api/users/index.ts', urlPattern: '/api/users', methods: ['GET', 'POST'], kind: 'serverless', config: {} },
  { filePath: 'src/api/users/[id].ts', urlPattern: '/api/users/:id', methods: ['GET', 'PUT', 'DELETE'], kind: 'hot', config: {} },
  { filePath: 'src/api/posts/[postId]/comments/[commentId].ts', urlPattern: '/api/posts/:postId/comments/:commentId', methods: ['GET'], kind: 'serverless', config: {} },
  { filePath: 'src/api/assets.ts', urlPattern: '/api/assets/*', methods: ['GET'], kind: 'serverless', config: {} },
];

const pageRoutes: PageRoute[] = [
  { filePath: 'src/pages/index.tsx', urlPattern: '/', mode: 'server', config: {} },
  { filePath: 'src/pages/about.tsx', urlPattern: '/about', mode: 'static', config: {} },
  { filePath: 'src/pages/blog/[slug].tsx', urlPattern: '/blog/:slug', mode: 'server', config: {} },
  { filePath: 'src/pages/docs/[...path].tsx', urlPattern: '/docs/*', mode: 'static', config: {} },
];

describe('compileRoutes', () => {
  it('compiles routes for reuse', () => {
    const compiled = compileRoutes(apiRoutes);
    expect(compiled).toHaveLength(apiRoutes.length);
    expect(compiled[0]).toHaveProperty('regex');
    expect(compiled[0]).toHaveProperty('paramNames');
  });

  it('produces stable output for the same input', () => {
    const a = compileRoutes(apiRoutes);
    const b = compileRoutes(apiRoutes);
    expect(a.map(r => r.regex.source)).toEqual(b.map(r => r.regex.source));
  });
});

describe('matchApiPath', () => {
  it('returns true for an exact static match', () => {
    expect(matchApiPath(apiRoutes, '/api/hello')).toBe(true);
  });

  it('returns false for a non-existent path', () => {
    expect(matchApiPath(apiRoutes, '/api/nonexistent')).toBe(false);
  });

  it('returns true regardless of HTTP method', () => {
    // /api/hello only has GET, but matchApiPath is method-agnostic
    expect(matchApiPath(apiRoutes, '/api/hello')).toBe(true);
  });

  it('matches :param patterns', () => {
    expect(matchApiPath(apiRoutes, '/api/users/42')).toBe(true);
    expect(matchApiPath(apiRoutes, '/api/users/abc-xyz')).toBe(true);
  });

  it('matches wildcard patterns', () => {
    expect(matchApiPath(apiRoutes, '/api/assets/images/logo.png')).toBe(true);
    expect(matchApiPath(apiRoutes, '/api/assets/')).toBe(true);
  });

  it('does not match partial paths', () => {
    expect(matchApiPath(apiRoutes, '/api/hell')).toBe(false);
    expect(matchApiPath(apiRoutes, '/api/hello/extra')).toBe(false);
  });

  it('works with pre-compiled routes', () => {
    const compiled = compileRoutes(apiRoutes);
    expect(matchApiPath(compiled, '/api/users/99')).toBe(true);
    expect(matchApiPath(compiled, '/not/found')).toBe(false);
  });

  it('escapes regex-special characters in static segments', () => {
    const specialRoutes: ApiRoute[] = [
      { filePath: 'test.ts', urlPattern: '/api/v1.0/status', methods: ['GET'], kind: 'serverless', config: {} },
    ];
    expect(matchApiPath(specialRoutes, '/api/v1.0/status')).toBe(true);
    // dot must be literal — /api/v1X0/status should NOT match
    expect(matchApiPath(specialRoutes, '/api/v1X0/status')).toBe(false);
  });
});

describe('compilePageRoutes', () => {
  it('compiles page routes into regex matchers', () => {
    const compiled = compilePageRoutes(pageRoutes);
    expect(compiled).toHaveLength(pageRoutes.length);
    expect(compiled[0]).toHaveProperty('regex');
    expect(compiled[0]).toHaveProperty('paramNames');
    expect(compiled[0]).toHaveProperty('page');
  });
});

describe('matchPageRoute', () => {
  it('matches the named catch-all emitted by the file scanner', () => {
    const page: PageRoute = { filePath: 'src/pages/docs/[...rest].tsx', urlPattern: fileToUrlPattern('docs/[...rest].tsx', ''), mode: 'server', config: {} };
    expect(page.urlPattern).toBe('/docs/*rest');
    const compiled = compilePageRoutes([page]);
    expect(matchPageRoute(compiled, '/docs/a/b')?.params).toEqual({ rest: 'a/b' });
    expect(matchPageRoute(compiled, '/docs/a/brest')?.params).toEqual({ rest: 'a/brest' });
    expect(matchPageRoute(compiled, '/docs/hello%20world/a%2Fb')?.params).toEqual({ rest: 'hello world/a/b' });
    expect(matchPageRoute(compiled, '/docs/%ZZ')?.params).toEqual({ rest: '%ZZ' });
    expect(matchPageRoute(compiled, '/docs/')?.params).toEqual({ rest: '' });
    expect(matchPageRoute(compiled, '/docs')).toBeNull();
  });

  it('combines scanner-generated dynamic and named catch-all API segments', () => {
    const route: ApiRoute = { filePath: 'src/api/v1.0/[id]/[...rest].ts', urlPattern: fileToUrlPattern('v1.0/[id]/[...rest].ts', '/api'), methods: ['GET'], kind: 'serverless', config: {} };
    const compiled = compileRoutes([route]);
    expect(compiled[0].paramNames).toEqual(['id', 'rest']);
    expect(matchApiPath(compiled, '/api/v1.0/42/a/b')).toBe(true);
    expect(matchApiPath(compiled, '/api/v1X0/42/a/b')).toBe(false);
  });

  it('matches the root page', () => {
    const result = matchPageRoute(pageRoutes, '/');
    expect(result).not.toBeNull();
    expect(result!.page.filePath).toBe('src/pages/index.tsx');
    expect(result!.params).toEqual({});
  });

  it('matches a static page', () => {
    const result = matchPageRoute(pageRoutes, '/about');
    expect(result).not.toBeNull();
    expect(result!.page.filePath).toBe('src/pages/about.tsx');
  });

  it('extracts :param from page routes', () => {
    const result = matchPageRoute(pageRoutes, '/blog/my-post');
    expect(result).not.toBeNull();
    expect(result!.params).toEqual({ slug: 'my-post' });
  });

  it('URL-decodes page params', () => {
    const result = matchPageRoute(pageRoutes, '/blog/hello%20world');
    expect(result).not.toBeNull();
    expect(result!.params.slug).toBe('hello world');
  });

  it('matches catch-all page routes', () => {
    const result = matchPageRoute(pageRoutes, '/docs/api/reference/foo');
    expect(result).not.toBeNull();
    expect(result!.params['*']).toBe('api/reference/foo');
  });

  it('returns null for unmatched paths', () => {
    expect(matchPageRoute(pageRoutes, '/not-a-page')).toBeNull();
  });

  it('works with pre-compiled page routes', () => {
    const compiled = compilePageRoutes(pageRoutes);
    const result = matchPageRoute(compiled, '/blog/test-slug');
    expect(result).not.toBeNull();
    expect(result!.params.slug).toBe('test-slug');
  });
});

describe('route ranking', () => {
  // Listed least specific first, the way readdir lists `[...rest]`, `[id]`
  // and then letters, so a first match in list order is wrong for most URLs.
  const patterns = [
    '/*all', '/:lang/*rest', '/docs/*rest', '/items/*rest', '/items/:id', '/items/item-03',
    '/users/:id/*rest', '/users/:id/:tab', '/users/:id/edit', '/users/me/:tab', '/about', '/',
  ];
  const urls = [
    '/', '/about', '/zzz', '/en/x/y', '/docs/a', '/items/item-03', '/items/x', '/items/a/b',
    '/users/1/edit', '/users/1/settings', '/users/me/settings', '/users/1/a/b',
  ];
  const pages: PageRoute[] = patterns.map((urlPattern) => ({ filePath: urlPattern, urlPattern, mode: 'server', config: {} }));
  // The production server's page routes, as buildWhatRoutes hands them to what-router.
  const whatRoutes = patterns.map((urlPattern) => ({ path: urlPattern.replace(/\*([A-Za-z0-9_]+)/g, '*:$1'), urlPattern }));

  it.each(urls)('picks the page what-router picks for %s', (url) => {
    const production = (matchRoute(url, whatRoutes) as { route: { urlPattern: string } } | null)?.route.urlPattern;
    expect(production).toBeDefined();
    expect(matchPageRoute(compilePageRoutes(pages), url)?.page.urlPattern).toBe(production);
  });

  it('ranks a concrete page before its dynamic and catch-all siblings', () => {
    expect(matchPageRoute(pages, '/items/item-03')?.page.urlPattern).toBe('/items/item-03');
    expect(matchPageRoute(pages, '/items/item-04')?.params).toEqual({ id: 'item-04' });
  });

  it('compiles API routes most specific first', () => {
    const routes: ApiRoute[] = ['/api/things/*rest', '/api/things/:id', '/api/things/special'].map(
      (urlPattern) => ({ filePath: urlPattern, urlPattern, methods: ['GET'], kind: 'serverless', config: {} }),
    );
    expect(compileRoutes(routes).map((r) => r.route.urlPattern)).toEqual(['/api/things/special', '/api/things/:id', '/api/things/*rest']);
  });
});

describe('ROUTE_PARAMS_SOURCE', () => {
  const { compileRoutePattern, matchRoutePath, routeParamsFromMatch } = new Function(
    `${ROUTE_PARAMS_SOURCE}\nreturn { compileRoutePattern, matchRoutePath, routeParamsFromMatch };`,
  )() as {
    compileRoutePattern: (pattern: string) => { regex: RegExp; paramNames: string[] };
    matchRoutePath: (regex: RegExp, pathname: string) => RegExpExecArray | null;
    routeParamsFromMatch: (names: string[], match: RegExpMatchArray) => Record<string, string> | null;
  };

  it('compiles every pattern to the regex compileRoutes builds', () => {
    for (const urlPattern of ['/api/hello', '/api/users/:id', '/api/v1.0/:id/*rest', '/api/assets/*', '/docs/*path', '/api/a+b/(x)/$/:id', '/a/::b', '/a/:/b', 'x:id', '/a/:id:x', '/a/*rest/:id', '/{a}/[b]/^c|d?\\e']) {
      const [typed] = compileRoutes([{ filePath: 'x', urlPattern, methods: ['GET'], kind: 'serverless', config: {} }]);
      const generated = compileRoutePattern(urlPattern);
      expect(generated.regex.source).toBe(typed.regex.source);
      expect(generated.paramNames).toEqual(typed.paramNames);
    }
  });

  it.each([
    ['/', '/', {}],
    ['/api/files/*rest', '/api/files/', { rest: '' }],
    ['/api/files/*rest', '/api/files/a/b/', { rest: 'a/b' }],
    ['/api/files/*rest', '/api/files/a/b//', { rest: 'a/b//' }],
    ['/api/:id/', '/api/a%2Fb/', { id: 'a/b' }],
  ] as const)('matches %s against %s with the same captures as the runtime', (pattern, pathname, expected) => {
    const page = { ...pageRoutes[0], urlPattern: pattern };
    const { regex, paramNames } = compileRoutePattern(pattern);
    const match = matchRoutePath(regex, pathname);
    expect(match && routeParamsFromMatch(paramNames, match)).toEqual(expected);
    expect(matchPageRoute([page], pathname)?.params).toEqual(expected);
  });

  it('decodes params and gives null for a malformed escape', () => {
    const { regex, paramNames } = compileRoutePattern('/api/:id/*rest');
    expect(routeParamsFromMatch(paramNames, '/api/a%2Fb/x/caf%C3%A9'.match(regex)!)).toEqual({ id: 'a/b', rest: 'x/café' });
    expect(routeParamsFromMatch(paramNames, '/api/a/x/%ZZ'.match(regex)!)).toBeNull();
  });
});
