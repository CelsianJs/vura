import { describe, expect, it } from 'vitest';
import {
  MANIFEST_FEATURES, SCHEMA_VERSION, ManifestValidationError,
  deriveRequiredFeatures, evaluateCapabilities, isVersionedManifest,
  parseManifest, validateManifest, resolvePagePlacement, pageComputeClass, resolveMiddlewarePlacement, middlewareMayRun,
  type ManifestV1, type RouteManifest, type FunctionArtifact,
} from '../src/index.js';

function empty(): RouteManifest {
  return { api: [], pages: [], layouts: [], timestamp: '2026-09-06T12:00:00.000Z' };
}

function realistic(): RouteManifest {
  return {
    api: [
      {
        filePath: 'src/api/chat.ts', urlPattern: '/api/chat', methods: ['GET'], kind: 'hot',
        hasWebsocket: true,
        config: { kind: 'hot', compute: { class: 'dedicated', size: 'small', memory: '512mb', cpu: 1 },
          machine: { memoryMb: 512, cpus: 1 }, custom: { queue: ['chat', 42, null] } },
      },
      {
        filePath: 'src/api/jobs/nightly.ts', urlPattern: '/api/jobs/nightly', methods: ['POST'], kind: 'task',
        config: { kind: 'task', schedule: '0 2 * * *', compute: { class: 'function', memory: '1gb' } },
      },
    ],
    pages: [{
      filePath: 'src/pages/blog/[slug].tsx', urlPattern: '/blog/:slug', mode: 'server',
      layout: 'src/pages/_layout.tsx', layouts: ['src/pages/_layout.tsx', 'src/pages/blog/_layout.tsx'],
      hasLoader: true, hasGetServerData: false,
      config: { mode: 'server', streaming: true, revalidate: 60, swr: 120, tags: 'posts,blog',
        metadata: { title: 'Blog', robots: false } },
    }, {
      filePath: 'src/pages/news.tsx', urlPattern: '/news', mode: 'server',
      hasLoader: false, hasGetServerData: false, config: { revalidate: 60 },
    }],
    layouts: [
      { filePath: 'src/pages/_layout.tsx', dirPattern: '' },
      { filePath: 'src/pages/blog/_layout.tsx', dirPattern: 'blog' },
    ],
    middleware: 'src/middleware.ts',
    actions: [{ filePath: 'src/actions/admin/users.ts', moduleId: 'admin/users', exports: ['create', 'deleteUser'] }],
    timestamp: '2026-09-06T12:00:00.000Z',
  };
}

function versioned(manifest = realistic()): ManifestV1 {
  return { ...manifest, schemaVersion: SCHEMA_VERSION, requiredFeatures: deriveRequiredFeatures(manifest) };
}

describe('manifest contract', () => {
  it('round-trips realistic current unversioned metadata with explicit compatibility', () => {
    const fixture = { ...realistic(), buildMetadata: { git: 'abc123', artifacts: ['server', 'static'] } };
    const json = JSON.stringify(fixture);
    expect(parseManifest(json, { allowLegacy: true })).toEqual(fixture);
    expect(JSON.stringify(parseManifest(json, { allowLegacy: true }))).toBe(json);
  });

  it('preserves omitted optional fields without defaulting or mutating the input', () => {
    const fixture = empty();
    const parsed = parseManifest(fixture, { allowLegacy: true });
    expect(parsed).toBe(fixture);
    expect(parsed).not.toHaveProperty('actions');
    expect(parsed).not.toHaveProperty('middleware');
    expect(parsed).not.toHaveProperty('schemaVersion');
    expect(isVersionedManifest(parsed)).toBe(false);
  });

  it('accepts explicit v1 without any legacy option and retains every field', () => {
    const fixture = versioned();
    expect(parseManifest(JSON.stringify(fixture))).toEqual(fixture);
    expect(isVersionedManifest(parseManifest(fixture))).toBe(true);
  });

  it('accepts an empty v1 manifest with no requirements', () => {
    expect(parseManifest(versioned(empty()))).toEqual(versioned(empty()));
  });

  it('fails closed on missing schema version by default', () => {
    const result = validateManifest(empty());
    expect(result).toMatchObject({ success: false, issues: [{ path: '$.schemaVersion', code: 'missing_version' }] });
    expect(() => parseManifest(empty())).toThrow(ManifestValidationError);
  });

  it.each([0, 2, 99, '1', null, undefined])('never downgrades explicit version %s to legacy', schemaVersion => {
    const fixture = { ...empty(), schemaVersion, requiredFeatures: [] };
    expect(validateManifest(fixture, { allowLegacy: true })).toMatchObject({
      success: false, issues: expect.arrayContaining([expect.objectContaining({ path: '$.schemaVersion', code: 'unsupported_version' })]),
    });
  });

  it('requires an explicit feature list in v1 and rejects unknown or duplicate features', () => {
    expect(() => parseManifest({ ...empty(), schemaVersion: 1 })).toThrow('$.requiredFeatures');
    expect(() => parseManifest({ ...versioned(empty()), requiredFeatures: ['future-unsafe-feature'] })).toThrow('Unknown required feature');
    expect(() => parseManifest({ ...versioned(empty()), requiredFeatures: ['api', 'api'] })).toThrow('Duplicate required feature');
  });

  it('does not ignore unknown feature requirements on legacy-shaped input', () => {
    expect(() => parseManifest({ ...empty(), requiredFeatures: ['future-feature'] }, { allowLegacy: true })).toThrow('Unknown required feature');
  });

  it('refuses underdeclared v1 features instead of silently adding them', () => {
    const fixture = versioned();
    fixture.requiredFeatures = fixture.requiredFeatures.filter(feature => feature !== 'actions');
    expect(() => parseManifest(fixture)).toThrow('$.requiredFeatures: Missing required feature: actions');
  });

  it('allows additional known requirements for behavior not visible to the scanner', () => {
    const fixture = versioned(empty());
    fixture.requiredFeatures = ['streaming'];
    expect(parseManifest(fixture)).toEqual(fixture);
    expect(evaluateCapabilities(fixture, { name: 'Minimal target', supportedFeatures: [] })).toMatchObject({
      compatible: false, unsupportedFeatures: ['streaming'],
    });
  });

  it('derives all visible requirements in stable registry order', () => {
    expect(deriveRequiredFeatures(realistic())).toEqual([
      'api', 'server-pages', 'layouts', 'actions', 'middleware', 'loaders',
      'websocket', 'streaming', 'isr', 'tasks', 'scheduled-tasks', 'function-compute', 'dedicated-compute',
    ]);
    const fixture = realistic();
    for (const mode of ['static', 'client', 'hybrid'] as const) {
      fixture.pages.push({ filePath: `src/pages/${mode}.tsx`, urlPattern: `/${mode}`, mode,
        hasLoader: false, hasGetServerData: true, config: {} });
    }
    expect(deriveRequiredFeatures(fixture)).toEqual([...MANIFEST_FEATURES]);
  });

  it.each([true, false, undefined])('derives API streaming for streaming=%s', streaming => {
    const fixture = empty();
    fixture.api = [{
      filePath: 'src/api/events.ts', urlPattern: '/api/events', methods: ['GET'],
      kind: 'serverless', config: streaming === undefined ? {} : { streaming },
    }];

    expect(deriveRequiredFeatures(fixture).includes('streaming')).toBe(streaming === true);
  });

  it('keeps task semantics separate from canonical compute placement', () => {
    const fixture = realistic();
    fixture.api = [{ ...fixture.api[1]!, config: { kind: 'task', hot: true, compute: { class: 'dedicated' } } }];
    expect(deriveRequiredFeatures(fixture)).toContain('tasks');
    expect(deriveRequiredFeatures(fixture)).toContain('dedicated-compute');
    expect(deriveRequiredFeatures(fixture)).not.toContain('function-compute');
    fixture.api[0]!.config.compute = { class: 'function', memory: '1gb' };
    expect(deriveRequiredFeatures(fixture)).toContain('function-compute');
    expect(deriveRequiredFeatures(fixture)).not.toContain('dedicated-compute');
  });

  it('does not demand ISR for no-cache, streaming, or build-time page modes', () => {
    const fixture = realistic();
    fixture.pages = [{ ...fixture.pages[1]!, config: { revalidate: 0 } }];
    expect(deriveRequiredFeatures(fixture)).not.toContain('isr');
    fixture.pages[0]!.config.swr = 60;
    expect(deriveRequiredFeatures(fixture)).toContain('isr');
    fixture.pages[0]!.config = { streaming: true, revalidate: 60 };
    expect(deriveRequiredFeatures(fixture)).toContain('streaming');
    expect(deriveRequiredFeatures(fixture)).not.toContain('isr');
    fixture.pages[0]!.mode = 'static';
    expect(deriveRequiredFeatures(fixture)).not.toContain('streaming');
    expect(deriveRequiredFeatures(fixture)).not.toContain('isr');
  });

  it('recognizes legacy placement signals without rewriting them', () => {
    const fixture = realistic();
    fixture.api = [{ ...fixture.api[1]!, config: { placement: 'hot', machine: { memoryMb: 512 } } }];
    expect(parseManifest(fixture, { allowLegacy: true })).toBe(fixture);
    expect(deriveRequiredFeatures(fixture)).toContain('dedicated-compute');
  });

  it.each(['legacy', 'v1'])('rejects contradictory resolved kind and compute before admitting a target (%s)', format => {
    for (const [kind, computeClass] of [['hot', 'function'], ['serverless', 'dedicated']] as const) {
      const fixture = empty();
      fixture.api = [{ filePath: 'src/api/x.ts', urlPattern: '/api/x', methods: ['GET'], kind,
        config: { compute: { class: computeClass } } }];
      const input = format === 'v1' ? versioned(fixture) : fixture;
      expect(() => parseManifest(input, { allowLegacy: true })).toThrow('$.api[0].config.compute.class');
      expect(() => evaluateCapabilities(input, { name: 'Functions only', supportedFeatures: ['api', 'function-compute'] }))
        .toThrow('Compute class conflicts with resolved route kind');
      expect(() => evaluateCapabilities(input, { name: 'All features', supportedFeatures: MANIFEST_FEATURES }))
        .toThrow('Compute class conflicts with resolved route kind');
    }
  });

  it.each(['legacy', 'v1'])('rejects incompatible declared workload and resolved kind (%s)', format => {
    for (const [kind, sourceKind] of [
      ['serverless', 'hot'], ['serverless', 'task'], ['hot', 'task'], ['task', 'serverless'], ['task', 'hot'],
    ] as const) {
      const fixture = empty();
      fixture.api = [{ filePath: 'src/api/x.ts', urlPattern: '/api/x', methods: ['GET'], kind,
        config: { kind: sourceKind } }];
      expect(() => parseManifest(format === 'v1' ? versioned(fixture) : fixture, { allowLegacy: true }))
        .toThrow('$.api[0].config.kind');
    }
  });

  it.each(['legacy', 'v1'])('preserves valid normalized source kind and independent task placement (%s)', format => {
    const fixture = empty();
    fixture.api = [
      { filePath: 'src/api/x.ts', urlPattern: '/api/x', methods: ['GET'], kind: 'hot',
        config: { kind: 'serverless', compute: { class: 'dedicated' } } },
      { filePath: 'src/api/a.ts', urlPattern: '/api/a', methods: ['POST'], kind: 'task',
        config: { kind: 'task', compute: { class: 'function', memory: '1gb' } } },
      { filePath: 'src/api/b.ts', urlPattern: '/api/b', methods: ['POST'], kind: 'task',
        config: { kind: 'task', hot: true, compute: { class: 'dedicated' } } },
      { filePath: 'src/api/c.ts', urlPattern: '/api/c', methods: ['POST'], kind: 'task', config: {} },
    ];
    const input = format === 'v1' ? versioned(fixture) : fixture;
    expect(parseManifest(input, { allowLegacy: true })).toBe(input);
    expect(evaluateCapabilities(input, { name: 'Verified fixture target', supportedFeatures: MANIFEST_FEATURES }).compatible).toBe(true);
  });

  it('refuses unsupported targets with actionable feature diagnostics', () => {
    const result = evaluateCapabilities(versioned(), { name: 'Test Worker', supportedFeatures: ['api', 'server-pages'] });
    expect(result.compatible).toBe(false);
    expect(result.unsupportedFeatures).toContain('websocket');
    expect(result.diagnostics).toContainEqual({ path: '$.requiredFeatures', code: 'unsupported_feature',
      message: 'Test Worker does not support required feature: websocket' });
    expect(evaluateCapabilities(versioned(), { name: 'Verified fixture target', supportedFeatures: MANIFEST_FEATURES }).compatible).toBe(true);
  });

  it('validates before capability evaluation, preventing unknown requirements from disappearing', () => {
    const malformed = { ...empty(), schemaVersion: 99, requiredFeatures: ['future'] };
    expect(() => evaluateCapabilities(malformed, { name: 'Test', supportedFeatures: MANIFEST_FEATURES })).toThrow('Unsupported schema version');
  });

  it.each(['../secrets.ts', '/etc/passwd', 'src/../secret.ts', 'C:\\secret.ts', '\\\\host\\share', 'src\\..\\secret.ts', 'src//api.ts', 'src\u0000/api.ts'])('rejects unsafe artifact path %s', filePath => {
    const fixture = realistic();
    fixture.api[0]!.filePath = filePath;
    expect(() => parseManifest(fixture, { allowLegacy: true })).toThrow('$.api[0].filePath');
  });

  it('preserves valid Windows scanner-relative file and layout paths', () => {
    const fixture = realistic();
    fixture.pages[0]!.filePath = 'src\\pages\\blog\\[slug].tsx';
    fixture.pages[0]!.layout = 'src\\pages\\_layout.tsx';
    fixture.layouts[1]!.dirPattern = 'blog\\archive';
    expect(parseManifest(fixture, { allowLegacy: true })).toEqual(fixture);
  });

  it.each(['api/foo', '/api/../foo', '/api//foo', '/api/foo?bar', '/api/foo#bar', '/api\\foo'])('rejects malformed URL pattern %s', urlPattern => {
    const fixture = realistic();
    fixture.api[0]!.urlPattern = urlPattern;
    expect(() => parseManifest(fixture, { allowLegacy: true })).toThrow('$.api[0].urlPattern');
  });

  it('validates malformed present fields in legacy mode rather than silently dropping them', () => {
    const fixture = { ...realistic(), actions: null, middleware: 123 };
    expect(validateManifest(fixture, { allowLegacy: true })).toMatchObject({ success: false, issues: expect.arrayContaining([
      expect.objectContaining({ path: '$.actions' }), expect.objectContaining({ path: '$.middleware' }),
    ]) });
    expect(() => parseManifest({ ...empty(), middleware: undefined }, { allowLegacy: true })).toThrow('$.middleware');
  });

  it('reports exact nested enum, boolean, config, and action field paths', () => {
    const fixture = { ...realistic(),
      api: [{ filePath: 'src/api/x.ts', urlPattern: '/api/x', kind: 'edge', methods: ['TRACE'], hasWebsocket: 'yes', config: { compute: { class: 'edge' } } }],
      pages: [{ filePath: 'src/pages/x.tsx', urlPattern: '/x', mode: 'edge', hasLoader: 'yes', hasGetServerData: false, config: { streaming: 'yes', revalidate: -1 } }],
      actions: [{ filePath: 'src/actions/x.ts', moduleId: '../x', exports: [false] }],
    };
    const result = validateManifest(fixture, { allowLegacy: true });
    expect(result.success).toBe(false);
    if (result.success) throw new Error('Expected invalid fixture');
    expect(result.issues.map(issue => issue.path)).toEqual(expect.arrayContaining([
      '$.api[0].kind', '$.api[0].methods[0]', '$.api[0].hasWebsocket', '$.api[0].config.compute.class',
      '$.pages[0].mode', '$.pages[0].hasLoader', '$.pages[0].config.streaming', '$.pages[0].config.revalidate',
      '$.actions[0].moduleId', '$.actions[0].exports[0]',
    ]));
  });

  it('accepts array tags, optional old metadata, catch-all routes, and websocket-only hot routes', () => {
    const fixture = realistic();
    fixture.api[0]!.methods = [];
    fixture.pages[0]!.urlPattern = '/docs/*rest';
    fixture.pages[0]!.config.tags = ['docs', 'public'];
    delete fixture.pages[0]!.layout;
    delete fixture.pages[0]!.layouts;
    expect(parseManifest(fixture, { allowLegacy: true })).toEqual(fixture);
  });

  it.each(['{', null, [], 1])('returns diagnostics for non-manifests: %s', value => {
    expect(validateManifest(value).success).toBe(false);
  });
});

describe('function table', () => {
  /** realistic() plus a dedicated server page and the functions a build would emit for it. */
  function withFunctions(functions?: FunctionArtifact[]): RouteManifest {
    const manifest = realistic();
    manifest.pages.push({
      filePath: 'src/pages/admin.tsx', urlPattern: '/admin', mode: 'server', hasLoader: false, hasGetServerData: false,
      config: { mode: 'server', compute: { class: 'dedicated' } },
    }, {
      filePath: 'src/pages/about.tsx', urlPattern: '/about', mode: 'hybrid', hasLoader: false, hasGetServerData: false, config: {},
    });
    manifest.functions = functions ?? [
      { name: 'vura_pages', kind: 'pages', routes: [
        { pattern: '/blog/:slug', methods: ['GET', 'HEAD'] }, { pattern: '/news', methods: ['GET', 'HEAD'] },
      ] },
      { name: 'vura_actions', kind: 'actions', routes: [{ pattern: '/__vura/action', methods: ['GET', 'POST'] }] },
      { name: 'vura_middleware', kind: 'middleware', routes: [] },
    ];
    return manifest;
  }

  function issuesOf(manifest: unknown): string[] {
    const result = validateManifest(manifest, { allowLegacy: true });
    return result.success ? [] : result.issues.map(issue => `${issue.path}: ${issue.message}`);
  }

  it('round-trips a table that agrees with the manifest, versioned or not', () => {
    const fixture = withFunctions();
    expect(parseManifest(JSON.stringify(fixture), { allowLegacy: true })).toEqual(fixture);
    expect(parseManifest(versioned(fixture))).toEqual(versioned(fixture));
  });

  it('adds no required feature: a reader that ignores the table still serves every page from the hot server', () => {
    const fixture = withFunctions();
    const { functions: _functions, ...without } = fixture;
    expect(deriveRequiredFeatures(fixture)).toEqual(deriveRequiredFeatures(without));
  });

  it('places each page by mode, by the pages function, and by its own compute class', () => {
    const fixture = withFunctions();
    const place = (pattern: string) => resolvePagePlacement(fixture, fixture.pages.find(p => p.urlPattern === pattern)!);
    expect(place('/blog/:slug')).toEqual({ placement: 'function', functionName: 'vura_pages' });
    expect(place('/admin')).toEqual({ placement: 'dedicated' });
    expect(place('/about')).toEqual({ placement: 'static' });
    expect(pageComputeClass(fixture.pages.find(p => p.urlPattern === '/admin')!)).toBe('dedicated');
    expect(pageComputeClass(fixture.pages[0]!)).toBe('function');
  });

  it('places every server page on the hot server when a manifest has no table, as before the table existed', () => {
    const fixture = realistic();
    expect(fixture.pages.map(page => resolvePagePlacement(fixture, page))).toEqual([
      { placement: 'dedicated' }, { placement: 'dedicated' },
    ]);
  });

  it('rejects malformed entries', () => {
    expect(issuesOf({ ...realistic(), functions: {} })).toEqual(['$.functions: Expected an array']);
    expect(issuesOf(withFunctions([
      { name: 'api_users', kind: 'pages', routes: [] },
      { name: 'vura_x', kind: 'edge' as never, routes: [{ pattern: 'nope', methods: ['TRACE' as never] }] },
    ]))).toEqual([
      '$.functions[0].name: Expected vura_ followed by 1 to 35 of a-z, 0-9 or _',
      '$.functions[1].kind: Expected one of: pages, actions, middleware',
      '$.functions[1].routes[0].pattern: Expected an absolute URL pattern without query, fragment, or traversal',
      '$.functions[1].routes[0].methods[0]: Expected one of: GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS',
    ]);
  });

  it('rejects duplicate names and kinds', () => {
    expect(issuesOf(withFunctions([
      { name: 'vura_pages', kind: 'pages', routes: [] },
      { name: 'vura_pages', kind: 'pages', routes: [] },
    ]))).toEqual([
      '$.functions[1].name: Duplicate function name',
      '$.functions[1].kind: Duplicate function kind',
    ]);
  });

  it('refuses a pages function that claims a page it cannot serve', () => {
    expect(issuesOf(withFunctions([{ name: 'vura_pages', kind: 'pages', routes: [
      { pattern: '/admin', methods: ['GET'] },
      { pattern: '/about', methods: ['GET'] },
      { pattern: '/missing', methods: ['GET'] },
      { pattern: '/news', methods: ['POST'] },
    ] }]))).toEqual([
      '$.functions[0].routes[0].pattern: A pages function serves only server pages without dedicated compute',
      '$.functions[0].routes[1].pattern: A pages function serves only server pages without dedicated compute',
      '$.functions[0].routes[2].pattern: A pages function serves only server pages without dedicated compute',
      '$.functions[0].routes[3].methods: A pages function answers GET and HEAD only',
    ]);
  });

  it('refuses actions and middleware functions the manifest has nothing for', () => {
    const fixture = withFunctions([
      { name: 'vura_actions', kind: 'actions', routes: [{ pattern: '/api/actions', methods: ['POST'] }] },
      { name: 'vura_middleware', kind: 'middleware', routes: [{ pattern: '/', methods: ['GET'] }] },
    ]);
    delete fixture.actions;
    delete fixture.middleware;
    expect(issuesOf(fixture)).toEqual([
      '$.functions[0].routes[0].pattern: An actions function answers /__vura/action only',
      '$.functions[0].kind: An actions function needs the manifest actions it runs',
      '$.functions[1].routes: A middleware function is called by the edge, not routed to',
      '$.functions[1].kind: A middleware function needs the manifest middleware it runs',
    ]);
  });

  it('accepts any page compute, as schema 1 always did, and keeps one it does not define on the hot server', () => {
    const fixture = realistic();
    const page = fixture.pages[0]!;
    for (const compute of [{ class: 'hot' }, { class: 'edge', cpu: 'x' }, 'hot', null]) {
      page.config.compute = compute;
      expect(issuesOf(fixture), JSON.stringify(compute)).toEqual([]);
      expect(pageComputeClass(page), JSON.stringify(compute)).toBe('dedicated');
    }
    page.config.compute = { class: 'function' };
    expect(pageComputeClass(page)).toBe('function');
    page.config.compute = {};
    expect(pageComputeClass(page)).toBe('function');
    delete page.config.compute;
    page.config.hot = true;
    expect(pageComputeClass(page)).toBe('dedicated');
  });

  it('places the middleware: none, in functions, on the hot server only, or as before the table', () => {
    const fixture = realistic();
    expect(fixture.middleware).toBeDefined();
    expect(resolveMiddlewarePlacement({ ...fixture, middleware: undefined })).toBe('none');
    expect(resolveMiddlewarePlacement(fixture)).toBe('legacy');
    expect(resolveMiddlewarePlacement({ ...fixture, functions: [] })).toBe('dedicated');
    expect(resolveMiddlewarePlacement({ ...fixture, functions: [{ name: 'vura_middleware', kind: 'middleware', routes: [] }] })).toBe('function');
    expect(issuesOf({ ...fixture, functions: [] })).toEqual([]);
  });

  it('validates the middleware matcher and answers for it as the runtime matches', () => {
    const fixture = realistic();
    const table = (matcher: unknown, kind = 'middleware') => ({ ...fixture, functions: [{ name: 'vura_middleware', kind, routes: [], matcher }] });
    expect(issuesOf(table(['/dashboard/:path*']))).toEqual([]);
    expect(issuesOf(table(['dashboard', 3]))).toEqual([
      '$.functions[0].matcher[0]: Expected a path pattern starting with /',
      '$.functions[0].matcher[1]: Expected a non-empty string',
    ]);
    expect(issuesOf({ ...table(['/a'], 'actions'), actions: [] })).toContain('$.functions[0].matcher: Only a middleware function has a matcher');

    const manifest = parseManifest(table(['/admin', '/team/:id', '/docs/:path*', '/assets/*']), { allowLegacy: true });
    const runs = (path: string) => middlewareMayRun(manifest, path);
    expect(['/admin', '/admin/', '/team/7', '/docs', '/docs/a/b', '/assets', '/assets/x.css'].filter(runs)).toHaveLength(7);
    expect(['/administer', '/team', '/team/7/x', '/doc', '/other'].some(runs)).toBe(false);
    expect(middlewareMayRun({ ...manifest, functions: [] }, '/anything')).toBe(true);
    expect(middlewareMayRun({ ...manifest, functions: [] }, '/__vura/action')).toBe(false);
    expect(middlewareMayRun({ ...manifest, middleware: undefined }, '/admin')).toBe(false);
  });

  it('knows a page by each of its addresses', () => {
    const manifest = { ...realistic(), functions: [{
      kind: 'middleware' as const, id: 'src/middleware', routes: ['*'], url: 'functions/middleware/index.js', matcher: ['/admin', '/team/7', '/über/:path*', '/%C3%A9t%C3%A9', '/größe/:id', '/100%'],
    }] };
    const runs = (path: string) => middlewareMayRun(manifest, path);
    const same = ['/%61dmin', '/admin/index.html', '/admin/index.html.gz', '//admin//', '/.%2Fadmin', '/x%2F..%2fadmin', '/x%5c..%5Cadmin', '/team%2F7', '/team/%37',
      '/über', '/%C3%BCber/a%2Fb', '/%c3%bcber', '/u%CC%88ber/a', '/été', '/%c3%a9t%c3%a9', '/gr%C3%B6%C3%9Fe/a%2fb', '/gr%C3%B6%C3%9Fe/a%5cb', '/100%25', '/%FF', '/admin%', '/__tasks/%2e%2e%2fadmin',
      // A path that leaves the folder and comes back by the folder's name.
      '/..%2Fstatic/admin', '/x/..%2f..%5Cpublic/admin', '/__vura/..%2F..%2Fstatic/admin',
      '/x%2F..%2Fu%CC%88ber/a'];
    expect(same.filter((path) => !runs(path))).toEqual([]);
    const other = ['/%2561dmin', '/admin%20', '/admin.html', '/index.html', '/team/%38', '/team%2F7%2F8', '/uber', '/ete', '/__vura/%61ction', '/__tasks', '/__tasks/admin'];
    expect(other.filter(runs)).toEqual([]);
    // "*", ":param" and ":rest*" cover a line break too, wherever it stands.
    const kinds = { ...manifest, functions: [{ ...manifest.functions[0]!, matcher: ['/größe/*', '/über/:id', '/files/:rest*'] }] };
    for (const sign of ['%0A', '%0D', '%0D%0A', '%C2%85', '%E2%80%A8', '%E2%80%A9', '\n', '\u2028']) {
      for (const path of [`/gr%C3%B6%C3%9Fe/7${sign}`, `/gr%C3%B6%C3%9Fe/${sign}7/8`, `/%C3%BCber/7${sign}`, `/%66iles/a${sign}/b`, `/files%2Fa${sign}`, `/files/${sign}`]) {
        expect([path, middlewareMayRun(kinds, path)]).toEqual([path, true]);
      }
    }
    // Only the framework's own endpoints are left out, not what begins like one.
    const every = { ...manifest, functions: [] };
    expect(['/__tasks', '/__tasks/run', '/__vura/x'].some((path) => middlewareMayRun(every, path))).toBe(false);
    expect(['/__tasks-list', '/__tasks%2f..%2fadmin', '/__vura/%2e%2e/%2e%2e%2fadmin', '/%5F_vura/x'].every((path) => middlewareMayRun(every, path))).toBe(true);
  });
});
