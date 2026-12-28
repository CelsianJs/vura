/** Pure data contract: no runtime, compiler, filesystem, or platform imports. */
export type RouteKind = 'serverless' | 'hot' | 'task';
export type PageMode = 'static' | 'server' | 'client' | 'hybrid';
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'HEAD' | 'OPTIONS';

export interface ApiRoute {
  filePath: string;
  urlPattern: string;
  methods: HttpMethod[];
  kind: RouteKind;
  hasWebsocket?: boolean;
  config: Record<string, unknown>;
}

export interface PageRoute {
  filePath: string;
  urlPattern: string;
  mode: PageMode;
  layout?: string;
  layouts?: string[];
  hasLoader: boolean;
  hasGetServerData: boolean;
  config: Record<string, unknown>;
}

export interface LayoutRoute {
  filePath: string;
  dirPattern: string;
}

export interface ActionModule {
  filePath: string;
  moduleId: string;
  exports: string[];
}

/**
 * A Worker function `vura build` emits beside the per-route API and task
 * functions. API and task functions keep their directory names derived from
 * the URL pattern (`api_*`, `task_api_*`); these always start with `vura_`, so
 * the two sets cannot collide.
 */
export type FunctionKind = 'pages' | 'actions' | 'middleware';
export interface FunctionRoute {
  /** URL pattern in manifest syntax (`:param`, `*rest`). */
  pattern: string;
  methods: HttpMethod[];
}
export interface FunctionArtifact {
  /** Directory under `dist/functions/` holding `index.js` and its sibling modules. */
  name: string;
  kind: FunctionKind;
  /** Requests the edge routes to it. Empty for `middleware`, which the edge calls before serving a static file. */
  routes: FunctionRoute[];
  /**
   * `middleware` only: the patterns of the middleware's `config.matcher`, as
   * read from its source at build time. Absent when it has none or the build
   * could not read them, and then it may run for any path. See `middlewareMayRun`.
   */
  matcher?: string[];
}

/** Unversioned shape retained for existing source consumers and producers. */
export interface RouteManifest {
  api: ApiRoute[];
  pages: PageRoute[];
  layouts: LayoutRoute[];
  middleware?: string;
  actions?: ActionModule[];
  /**
   * Written by `vura build`, never by the scanner, when the app has server
   * pages, actions or middleware. Empty when none of them could be emitted.
   * Absent from older builds and from builds with Worker functions turned off.
   */
  functions?: FunctionArtifact[];
  /** The version of `@celsian/vura-core` that made the build. Written by `vura build` since 0.13.2. */
  vuraVersion?: string;
  timestamp: string;
}

export const SCHEMA_VERSION = 1 as const;
export const MANIFEST_FEATURES = [
  'api', 'static-pages', 'server-pages', 'client-pages', 'hybrid-pages',
  'layouts', 'actions', 'middleware', 'loaders', 'legacy-server-data',
  'websocket', 'streaming', 'isr', 'tasks', 'scheduled-tasks',
  'function-compute', 'dedicated-compute',
] as const;
export type ManifestFeature = typeof MANIFEST_FEATURES[number];

export interface ManifestV1 extends RouteManifest {
  schemaVersion: typeof SCHEMA_VERSION;
  requiredFeatures: ManifestFeature[];
}

export type ParsedManifest = RouteManifest | ManifestV1;
/** Type guard for an already validated manifest (not an alternative validator). */
export function isVersionedManifest(manifest: ParsedManifest): manifest is ManifestV1 {
  return 'schemaVersion' in manifest && manifest.schemaVersion === SCHEMA_VERSION;
}
export interface ParseManifestOptions { allowLegacy?: boolean }
export interface ManifestIssue {
  path: string;
  code: 'invalid_type' | 'invalid_value' | 'unsupported_version' | 'missing_version' |
    'unknown_feature' | 'missing_feature' | 'invalid_json' | 'unsupported_feature';
  message: string;
}
export type ManifestValidationResult =
  | { success: true; manifest: ParsedManifest }
  | { success: false; issues: ManifestIssue[] };

export class ManifestValidationError extends Error {
  readonly issues: ManifestIssue[];
  constructor(issues: ManifestIssue[]) {
    super(issues.map(issue => `${issue.path}: ${issue.message}`).join('\n'));
    this.name = 'ManifestValidationError';
    this.issues = issues;
  }
}

type ObjectValue = Record<string, unknown>;
const own = (value: ObjectValue, key: string): boolean => Object.hasOwn(value, key);
const isObject = (value: unknown): value is ObjectValue => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};
const routeKinds = ['serverless', 'hot', 'task'];
const pageModes = ['static', 'server', 'client', 'hybrid'];
const httpMethods = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'];
const functionKinds = ['pages', 'actions', 'middleware'];
const FUNCTION_NAME = /^vura_[a-z0-9_]{1,35}$/;
/** The one path server actions answer on, on every target. */
export const ACTION_ENDPOINT = '/__vura/action';

/** Checks accumulate field-level diagnostics; they never strip unknown metadata. */
class Check {
  readonly issues: ManifestIssue[] = [];
  issue(path: string, message: string, code: ManifestIssue['code'] = 'invalid_value'): void {
    this.issues.push({ path, code, message });
  }
  object(value: unknown, path: string): value is ObjectValue {
    if (isObject(value)) return true;
    this.issue(path, 'Expected a plain object', 'invalid_type');
    return false;
  }
  string(value: unknown, path: string): value is string {
    if (typeof value === 'string' && value.length > 0) return true;
    this.issue(path, 'Expected a non-empty string', 'invalid_type');
    return false;
  }
  boolean(value: unknown, path: string): void {
    if (typeof value !== 'boolean') this.issue(path, 'Expected a boolean', 'invalid_type');
  }
  enum(value: unknown, allowed: readonly string[], path: string): void {
    if (typeof value !== 'string' || !allowed.includes(value)) {
      this.issue(path, `Expected one of: ${allowed.join(', ')}`);
    }
  }
  array(value: unknown, path: string, visit: (item: unknown, path: string) => void): void {
    if (!Array.isArray(value)) {
      this.issue(path, 'Expected an array', 'invalid_type');
      return;
    }
    for (let index = 0; index < value.length; index++) visit(value[index], `${path}[${index}]`);
  }
  relativePath(value: unknown, path: string, allowEmpty = false): void {
    if (allowEmpty && value === '') return;
    if (!this.string(value, path)) return;
    if (/^[A-Za-z]:|[\u0000-\u001f]/.test(value) ||
        value.split(/[\\/]/).some(part => part === '' || part === '.' || part === '..')) {
      this.issue(path, 'Expected a project-relative path without empty, dot, or parent segments');
    }
  }
  url(value: unknown, path: string): void {
    if (!this.string(value, path)) return;
    if (!value.startsWith('/') || /[\\\s?#\u0000-\u001f]/.test(value) || value.includes('//') ||
        value.split('/').some(part => part === '.' || part === '..')) {
      this.issue(path, 'Expected an absolute URL pattern without query, fragment, or traversal');
    }
  }
  optional(object: ObjectValue, key: string, path: string, visit: (value: unknown, path: string) => void): void {
    if (own(object, key)) visit(object[key], `${path}.${key}`);
  }
  positive(value: unknown, path: string, integer = false): void {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value))) {
      this.issue(path, `Expected a positive ${integer ? 'integer' : 'finite number'}`);
    }
  }
  config(value: unknown, path: string, kind: 'api' | 'page'): void {
    if (!this.object(value, path)) return;
    if (kind === 'page') {
      this.optional(value, 'mode', path, (v, p) => this.enum(v, pageModes, p));
      this.optional(value, 'revalidate', path, (v, p) => {
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) this.issue(p, 'Expected a non-negative finite number');
      });
      this.optional(value, 'tags', path, (v, p) => {
        if (typeof v !== 'string') this.array(v, p, (item, itemPath) => { this.string(item, itemPath); });
      });
      this.optional(value, 'swr', path, (v, p) => {
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) this.issue(p, 'Expected a non-negative finite number');
      });
    } else {
      this.optional(value, 'kind', path, (v, p) => this.enum(v, routeKinds, p));
      this.optional(value, 'hot', path, (v, p) => this.boolean(v, p));
      this.optional(value, 'schedule', path, (v, p) => { this.string(v, p); });
      this.optional(value, 'machine', path, (v, p) => { this.compute(v, p, false); });
      this.optional(value, 'compute', path, (v, p) => { this.compute(v, p, true); });
    }
    this.optional(value, 'streaming', path, (v, p) => this.boolean(v, p));
  }
  compute(value: unknown, path: string, canonical: boolean): void {
    if (!this.object(value, path)) return;
    if (canonical) {
      this.optional(value, 'class', path, (v, p) => this.enum(v, ['function', 'dedicated'], p));
      this.optional(value, 'size', path, (v, p) => this.enum(v, ['nano', 'small', 'medium', 'large', 'xlarge', '2xlarge', '4xlarge'], p));
    }
    for (const key of ['cpu', 'cpus']) this.optional(value, key, path, (v, p) => this.positive(v, p, true));
    this.optional(value, 'memoryMb', path, (v, p) => this.positive(v, p));
    this.optional(value, 'memory', path, (v, p) => {
      if (value.class === 'function') this.enum(v, ['1gb', '4gb', '6gb', '8gb', '12gb'], p);
      else if (typeof v === 'number') this.positive(v, p);
      else this.string(v, p);
    });
  }
}

/** Validate JSON text or an already-decoded object without changing its fields. */
export function validateManifest(input: unknown, options: ParseManifestOptions = {}): ManifestValidationResult {
  const check = new Check();
  let value: unknown = input;
  if (typeof input === 'string') {
    try { value = JSON.parse(input); }
    catch { return { success: false, issues: [{ path: '$', code: 'invalid_json', message: 'Invalid manifest JSON' }] }; }
  }
  if (!check.object(value, '$')) return { success: false, issues: check.issues };
  const versioned = own(value, 'schemaVersion');
  if (versioned && value.schemaVersion !== SCHEMA_VERSION) {
    check.issue('$.schemaVersion', 'Unsupported schema version; expected 1', 'unsupported_version');
  } else if (!versioned && !options.allowLegacy) {
    check.issue('$.schemaVersion', 'Missing schema version; legacy input requires allowLegacy: true', 'missing_version');
  }
  check.array(value.api, '$.api', (route, path) => {
    if (!check.object(route, path)) return;
    check.relativePath(route.filePath, `${path}.filePath`);
    check.url(route.urlPattern, `${path}.urlPattern`);
    check.enum(route.kind, routeKinds, `${path}.kind`);
    check.array(route.methods, `${path}.methods`, (method, p) => check.enum(method, httpMethods, p));
    check.optional(route, 'hasWebsocket', path, (v, p) => check.boolean(v, p));
    check.config(route.config, `${path}.config`, 'api');
    if (isObject(route.config)) {
      const compute = isObject(route.config.compute) ? route.config.compute : {};
      if ((route.kind === 'hot' && compute.class === 'function') ||
          (route.kind === 'serverless' && compute.class === 'dedicated')) {
        check.issue(`${path}.config.compute.class`, 'Compute class conflicts with resolved route kind');
      }
      // The compiler preserves source config.kind, so serverless -> hot is a
      // valid dedicated-placement normalization. Task semantics never change.
      const sourceKind = route.config.kind;
      if (typeof sourceKind === 'string' && routeKinds.includes(sourceKind) &&
          ((sourceKind === 'task') !== (route.kind === 'task') ||
            (sourceKind === 'hot' && route.kind !== 'hot'))) {
        check.issue(`${path}.config.kind`, 'Declared workload conflicts with resolved route kind');
      }
    }
    if (route.hasWebsocket === true && route.kind !== 'hot') check.issue(`${path}.hasWebsocket`, 'WebSocket routes require kind: hot');
  });
  check.array(value.pages, '$.pages', (page, path) => {
    if (!check.object(page, path)) return;
    check.relativePath(page.filePath, `${path}.filePath`);
    check.url(page.urlPattern, `${path}.urlPattern`);
    check.enum(page.mode, pageModes, `${path}.mode`);
    check.boolean(page.hasLoader, `${path}.hasLoader`);
    check.boolean(page.hasGetServerData, `${path}.hasGetServerData`);
    check.optional(page, 'layout', path, (v, p) => check.relativePath(v, p));
    check.optional(page, 'layouts', path, (v, p) => check.array(v, p, (item, itemPath) => check.relativePath(item, itemPath)));
    check.config(page.config, `${path}.config`, 'page');
    if (isObject(page.config) && own(page.config, 'mode') && page.config.mode !== page.mode) {
      check.issue(`${path}.config.mode`, 'Declared page mode conflicts with resolved mode');
    }
  });
  check.array(value.layouts, '$.layouts', (layout, path) => {
    if (!check.object(layout, path)) return;
    check.relativePath(layout.filePath, `${path}.filePath`);
    check.relativePath(layout.dirPattern, `${path}.dirPattern`, true);
  });
  check.optional(value, 'middleware', '$', (v, p) => check.relativePath(v, p));
  check.optional(value, 'actions', '$', (actions, path) => check.array(actions, path, (action, actionPath) => {
    if (!check.object(action, actionPath)) return;
    check.relativePath(action.filePath, `${actionPath}.filePath`);
    check.relativePath(action.moduleId, `${actionPath}.moduleId`);
    check.array(action.exports, `${actionPath}.exports`, (name, p) => { check.string(name, p); });
  }));
  check.optional(value, 'functions', '$', (functions, path) => checkFunctions(check, value, functions, path));
  if (check.string(value.timestamp, '$.timestamp') && !Number.isFinite(Date.parse(value.timestamp))) {
    check.issue('$.timestamp', 'Expected a parseable date-time string');
  }
  if (versioned || own(value, 'requiredFeatures')) {
    const seen = new Set<string>();
    check.array(value.requiredFeatures, '$.requiredFeatures', (feature, path) => {
      if (typeof feature !== 'string' || !MANIFEST_FEATURES.some(known => known === feature)) {
        check.issue(path, 'Unknown required feature', 'unknown_feature');
      } else if (seen.has(feature)) check.issue(path, 'Duplicate required feature');
      else seen.add(feature);
    });
  }
  if (check.issues.length > 0) return { success: false, issues: check.issues };
  // Every consumed field above was checked; the cast retains extension metadata.
  const manifest = value as unknown as ParsedManifest;
  if (versioned || own(value, 'requiredFeatures')) {
    const declared = value.requiredFeatures as ManifestFeature[];
    for (const feature of deriveRequiredFeatures(manifest)) {
      if (!declared.includes(feature)) check.issue('$.requiredFeatures', `Missing required feature: ${feature}`, 'missing_feature');
    }
  }
  return check.issues.length > 0 ? { success: false, issues: check.issues } : { success: true, manifest };
}

/**
 * The function table: well-formed entries, unique names and kinds, and routes
 * that agree with the rest of the manifest. A pages function may only claim a
 * server page that has not asked for dedicated compute; the actions and
 * middleware functions need the actions and middleware they run.
 */
function checkFunctions(check: Check, manifest: ObjectValue, functions: unknown, path: string): void {
  const names = new Set<string>();
  const kinds = new Set<string>();
  const pages = Array.isArray(manifest.pages) ? manifest.pages.filter(isObject) : [];
  check.array(functions, path, (fn, fnPath) => {
    if (!check.object(fn, fnPath)) return;
    if (check.string(fn.name, `${fnPath}.name`)) {
      if (!FUNCTION_NAME.test(fn.name)) check.issue(`${fnPath}.name`, 'Expected vura_ followed by 1 to 35 of a-z, 0-9 or _');
      else if (names.has(fn.name)) check.issue(`${fnPath}.name`, 'Duplicate function name');
      names.add(fn.name);
    }
    check.enum(fn.kind, functionKinds, `${fnPath}.kind`);
    if (typeof fn.kind === 'string' && kinds.has(fn.kind)) check.issue(`${fnPath}.kind`, 'Duplicate function kind');
    if (typeof fn.kind === 'string') kinds.add(fn.kind);
    check.array(fn.routes, `${fnPath}.routes`, (route, routePath) => {
      if (!check.object(route, routePath)) return;
      check.url(route.pattern, `${routePath}.pattern`);
      check.array(route.methods, `${routePath}.methods`, (method, p) => check.enum(method, httpMethods, p));
      if (fn.kind === 'pages') {
        const page = pages.find(candidate => candidate.urlPattern === route.pattern);
        if (!page || page.mode !== 'server' || pageComputeClass(page as unknown as PageRoute) === 'dedicated') {
          check.issue(`${routePath}.pattern`, 'A pages function serves only server pages without dedicated compute');
        }
        if (Array.isArray(route.methods) && route.methods.some(method => method !== 'GET' && method !== 'HEAD')) {
          check.issue(`${routePath}.methods`, 'A pages function answers GET and HEAD only');
        }
      } else if (fn.kind === 'actions' && route.pattern !== ACTION_ENDPOINT) {
        check.issue(`${routePath}.pattern`, `An actions function answers ${ACTION_ENDPOINT} only`);
      }
    });
    if (fn.kind === 'middleware' && Array.isArray(fn.routes) && fn.routes.length > 0) {
      check.issue(`${fnPath}.routes`, 'A middleware function is called by the edge, not routed to');
    }
    check.optional(fn, 'matcher', fnPath, (matcher, p) => {
      if (fn.kind !== 'middleware') check.issue(p, 'Only a middleware function has a matcher');
      check.array(matcher, p, (pattern, patternPath) => {
        if (check.string(pattern, patternPath) && !pattern.startsWith('/')) check.issue(patternPath, 'Expected a path pattern starting with /');
      });
    });
    if (fn.kind === 'middleware' && typeof manifest.middleware !== 'string') {
      check.issue(`${fnPath}.kind`, 'A middleware function needs the manifest middleware it runs');
    }
    if (fn.kind === 'actions' && !(Array.isArray(manifest.actions) && manifest.actions.length > 0)) {
      check.issue(`${fnPath}.kind`, 'An actions function needs the manifest actions it runs');
    }
  });
}

/**
 * The compute class a page asked for in `export const page = { compute: { class } }`.
 * Only a server page renders per request, so only a server page's answer
 * places anything. Schema 1 never validated a page's `compute`, so any value
 * is accepted: `function` and no answer place it in a function, and anything
 * else keeps it on the hot server, where it was before functions existed.
 * That covers `dedicated`, a class schema 1 does not define such as `hot`,
 * and the historical hot markers API routes use.
 */
export function pageComputeClass(page: PageRoute): 'function' | 'dedicated' {
  const config = isObject(page.config) ? page.config : {};
  if (config.compute !== undefined) {
    const compute = isObject(config.compute) ? config.compute : {};
    if (compute.class === 'function') return 'function';
    if (compute.class !== undefined || !isObject(config.compute)) return 'dedicated';
  }
  const legacyDedicated = config.hot === true ||
    ['runtime', 'placement', 'target'].some(key => config[key] === 'hot') ||
    (isObject(config.machine) && Object.keys(config.machine).length > 0);
  return legacyDedicated ? 'dedicated' : 'function';
}

export type PagePlacement =
  | { placement: 'static' }
  | { placement: 'function'; functionName: string }
  | { placement: 'dedicated' };

/**
 * Where a validated manifest's page is served from. Build-time modes (static,
 * client, hybrid) are files. A server page is a function when a pages function
 * lists its pattern and the hot server otherwise, so a manifest from a build
 * that emitted no pages function, including every build before the function
 * table existed, places every server page where it has always been.
 */
export function resolvePagePlacement(manifest: RouteManifest, page: PageRoute): PagePlacement {
  if (page.mode !== 'server') return { placement: 'static' };
  const fn = manifest.functions?.find(candidate =>
    candidate.kind === 'pages' && candidate.routes.some(route => route.pattern === page.urlPattern));
  return fn ? { placement: 'function', functionName: fn.name } : { placement: 'dedicated' };
}

/**
 * Where a validated manifest's middleware runs, for the requests a platform
 * serves from functions and static storage:
 *
 * - `none`: the app has no middleware.
 * - `function`: in Workers. The pages and API functions run it, and the
 *   middleware function answers for static files.
 * - `dedicated`: only on the hot server, because the build could not bundle it
 *   for a Worker. This build's API functions answer 503 on every path but the
 *   framework's own rather than run without it, so serve the API routes,
 *   server pages and files it may match from the hot server.
 * - `legacy`: a build without a function table, from before it existed or
 *   with Worker functions turned off. Its API functions run without the
 *   middleware, as they always did.
 */
export type MiddlewarePlacement = 'none' | 'function' | 'dedicated' | 'legacy';

export function resolveMiddlewarePlacement(manifest: RouteManifest): MiddlewarePlacement {
  if (!manifest.middleware) return 'none';
  if (manifest.functions === undefined) return 'legacy';
  return manifest.functions.some(fn => fn.kind === 'middleware') ? 'function' : 'dedicated';
}

/**
 * Paths middleware never sees on any target: the framework's own endpoints,
 * the ISR revalidation webhook and the task admin API. An auth guard that
 * answers 401 to the app's own cache purges would be hard to find.
 */
export const MIDDLEWARE_SKIPPED = ['/__vura/', '/__tasks/'];

/**
 * Whether the middleware may run for `pathname`, so an edge serving a static
 * file can skip the middleware function for the rest. The rules are the
 * runtime's `config.matcher`, see `matchMiddleware`. Without a middleware
 * entry or a matcher, any path but the framework's own may.
 */
export function middlewareMayRun(manifest: RouteManifest, pathname: string): boolean {
  if (!manifest.middleware) return false;
  const patterns = manifest.functions?.find(fn => fn.kind === 'middleware')?.matcher ?? [];
  return matchMiddleware(patterns.map(compileMatcher), pathname) !== null;
}

/** The escapes of a request path decoded, once, as a file or a parameter is looked up. Null when they are not valid text. */
export function decodePath(pathname: string): string | null {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

/** A path as text in one spelling (NFC). An escaped "/" or "\\" stays an escape: it is part of a name. */
function pathText(path: string): string | null {
  return decodePath(path.replace(/%(2f|5c)/gi, (_, code: string) => `%25${code.toUpperCase()}`))?.normalize('NFC') ?? null;
}

/**
 * The path without the escapes `encodeURIComponent` never writes, the others in
 * capitals: `/%61dmin` is `/admin`, `/%c3%bc` is `/%C3%BC`, `/c%2B%2B` stays.
 */
export function plainPath(pathname: string): string {
  return pathname.replace(/%[\da-f]{2}/gi, (escape) => {
    const sign = String.fromCharCode(parseInt(escape.slice(1), 16));
    return /[\w.~!'()*-]/.test(sign) ? sign : escape.toUpperCase();
  });
}

/**
 * The file or page a decoded path leads to: no "." or "..", no empty segment,
 * no final "/", and the folder for its index.html. Null when it climbs above
 * the root: where that ends depends on the folder's own name.
 */
function pathTarget(decoded: string): string | null {
  const segments: string[] = [];
  for (const segment of decoded.split(/[/\\]/)) {
    if (segment === '..') {
      if (segments.pop() === undefined) return null;
    } else if (segment !== '' && segment !== '.') segments.push(segment);
  }
  return `/${segments.join('/')}`.replace(/\/index\.html(?:\.br|\.gz)?$/, '') || '/';
}

export interface CompiledMatcher {
  regex: RegExp;
  names: string[];
  /** `regex` for the pattern's text: '/über' and '/%C3%BCber' name one page. */
  text: RegExp;
  /** On macOS and Windows: `text` for the name in `nameOnDisk`. */
  onDisk?: RegExp;
}

/** One spelling for all names a disk takes for the same: "/ADMIN" is "/admin", and on macOS "/straße" is also "/STRASSE". */
function nameOnDisk(text: string): string {
  return text.toLowerCase().toUpperCase().normalize('NFC');
}

/** Compile one `config.matcher` pattern: `/admin` exact, `/team/:id` one segment, `/docs/:path*` and `/assets/*` the rest of the path, a final slash allowed. */
export function compileMatcher(pattern: string): CompiledMatcher {
  const platform = (globalThis as { process?: { platform?: string } }).process?.platform;
  const caseless = platform === 'darwin' || platform === 'win32';
  const { source, names } = matcherSource(pattern);
  const text = pathText(pattern) ?? pattern.normalize('NFC');
  // "s": a line break is part of a name, and the "*" of a pattern covers it.
  const compiled: CompiledMatcher = { regex: new RegExp(source), names, text: new RegExp(matcherSource(text).source, caseless ? 'is' : 's') };
  if (caseless) compiled.onDisk = new RegExp(matcherSource(nameOnDisk(text)).source, 's');
  return compiled;
}

function matcherSource(pattern: string): { source: string; names: string[] } {
  const names: string[] = [];
  let source = '^';
  for (const segment of pattern.split('/')) {
    if (segment === '') continue;
    source += '/';
    const named = /^:([A-Za-z0-9_]+)(\*?)$/.exec(segment);
    if (named) names.push(named[1]!);
    if (segment === '*') source += '.*';
    else if (named) source += named[2] ? '(.*)' : '([^/]+)';
    else source += segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  // '/dashboard/:path*' matches '/dashboard' as well as '/dashboard/a/b'.
  if (source.endsWith('(.*)')) source = `${source.slice(0, -'/(.*)'.length)}(?:/(.*))?`;
  else if (source.endsWith('.*')) source = `${source.slice(0, -'/.*'.length)}(?:/.*)?`;
  return { source: `${source}/?$`, names };
}

/**
 * The parameters the matcher captures when the middleware must run for
 * `pathname`, or null. No matcher means every path.
 *
 * A file and a parameter are looked up by the decoded path, so a pattern is
 * compared with the path as it was sent and with what it leads to. A path
 * nobody can decode, or one that climbs above the root, may be any page: the
 * middleware runs.
 */
export function matchMiddleware(matchers: readonly CompiledMatcher[], pathname: string): Record<string, string> | null {
  const text = pathText(pathname);
  const decoded = decodePath(pathname);
  const target = decoded === null ? null : pathTarget(decoded.normalize('NFC'));
  const skipped = (path: string) => path === '/__tasks' || MIDDLEWARE_SKIPPED.some(prefix => path.startsWith(prefix));
  if (skipped(pathname) && skipped(`${text === null ? pathname : target}/`)) return null;
  if (matchers.length === 0) return {};
  const tries: Array<['regex' | 'text' | 'onDisk', string]> = [['regex', pathname]];
  if (text !== null) tries.push(['text', text]);
  if (target !== null) tries.push(['text', target], ['onDisk', nameOnDisk(target)]);
  for (const [kind, path] of tries) {
    for (const matcher of matchers) {
      const hit = matcher[kind]?.exec(path);
      // A value of the path as it was sent is written as `ctx.pathname` writes it.
      if (hit) return Object.fromEntries(matcher.names.flatMap((name, i) => hit[i + 1] === undefined ? [] : [[name, kind === 'regex' ? plainPath(hit[i + 1]!) : hit[i + 1]!]]));
    }
  }
  return target === null ? {} : null;
}

export function parseManifest(input: unknown, options: ParseManifestOptions = {}): ParsedManifest {
  const result = validateManifest(input, options);
  if (!result.success) throw new ManifestValidationError(result.issues);
  return result.manifest;
}

/** Derive requirements from validated metadata, never from a provider name. */
export function deriveRequiredFeatures(manifest: RouteManifest): ManifestFeature[] {
  const features = new Set<ManifestFeature>();
  if (manifest.api.length > 0) features.add('api');
  if (manifest.layouts.length > 0 || manifest.pages.some(page => page.layout || page.layouts?.length)) features.add('layouts');
  if (manifest.actions?.length) features.add('actions');
  if (manifest.middleware) features.add('middleware');
  for (const route of manifest.api) {
    if (route.kind === 'task') features.add('tasks');
    if (typeof route.config.schedule === 'string') features.add('scheduled-tasks');
    if (route.hasWebsocket) features.add('websocket');
    if (route.config.streaming === true) features.add('streaming');
    const compute = isObject(route.config.compute) ? route.config.compute : {};
    const legacyDedicated = route.kind === 'hot' || route.config.hot === true ||
      ['runtime', 'placement', 'target'].some(key => route.config[key] === 'hot') ||
      (isObject(route.config.machine) && Object.keys(route.config.machine).length > 0);
    const dedicated = compute.class === 'dedicated' || (compute.class === undefined && legacyDedicated);
    features.add(dedicated ? 'dedicated-compute' : 'function-compute');
  }
  for (const page of manifest.pages) {
    const byMode: Record<PageMode, ManifestFeature> = {
      static: 'static-pages', server: 'server-pages', client: 'client-pages', hybrid: 'hybrid-pages',
    };
    features.add(byMode[page.mode]);
    if (page.hasLoader) features.add('loaders');
    if (page.hasGetServerData) features.add('legacy-server-data');
    if (page.mode === 'server') {
      if (page.config.streaming === true) features.add('streaming');
      else if (typeof page.config.revalidate === 'number' &&
          (page.config.revalidate > 0 || (typeof page.config.swr === 'number' && page.config.swr > 0))) features.add('isr');
    }
  }
  return MANIFEST_FEATURES.filter(feature => features.has(feature));
}

export interface TargetCapabilities {
  name: string;
  supportedFeatures: readonly ManifestFeature[];
}
export interface CapabilityEvaluation {
  compatible: boolean;
  requiredFeatures: ManifestFeature[];
  unsupportedFeatures: ManifestFeature[];
  diagnostics: ManifestIssue[];
}

/** False means refuse this target, not silently degrade. Invalid manifests throw. */
export function evaluateCapabilities(manifest: ParsedManifest, target: TargetCapabilities): CapabilityEvaluation {
  parseManifest(manifest, { allowLegacy: true });
  const declared = 'requiredFeatures' in manifest ? manifest.requiredFeatures as ManifestFeature[] : [];
  const required = new Set([...deriveRequiredFeatures(manifest), ...declared]);
  const requiredFeatures = MANIFEST_FEATURES.filter(feature => required.has(feature));
  const unsupportedFeatures = requiredFeatures.filter(feature => !target.supportedFeatures.includes(feature));
  return {
    compatible: unsupportedFeatures.length === 0,
    requiredFeatures,
    unsupportedFeatures,
    diagnostics: unsupportedFeatures.map(feature => ({
      path: '$.requiredFeatures', code: 'unsupported_feature', message: `${target.name} does not support required feature: ${feature}`,
    })),
  };
}
