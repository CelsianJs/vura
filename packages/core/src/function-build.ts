/**
 * Worker functions for server pages, server actions and middleware.
 *
 * `vura build` has always written one Worker per API route and per task under
 * `dist/functions/`, and the Vura Platform runs those serverless. Everything
 * else that runs per request went only into the hot server entry, so a
 * platform could serve a server page, an action call or the project's
 * middleware from nowhere but an always-on server. This module emits the rest:
 *
 *   dist/functions/vura_pages/index.js       every server page that did not
 *                                            ask for dedicated compute, in one
 *                                            Worker, behind the middleware
 *   dist/functions/vura_actions/index.js     GET and POST /__vura/action, with
 *                                            the global hooks around them, as
 *                                            on the Node server
 *   dist/functions/vura_middleware/index.js  the middleware alone, for an edge
 *                                            to ask before it serves a static
 *                                            file (see middlewareDecision)
 *
 * and `middleware.js` beside every API function, which its entry runs first.
 * The manifest's `functions` table lists what was written (see the contract's
 * `resolvePagePlacement` and `resolveMiddlewarePlacement`). Hybrid, static and
 * client pages are files in `dist/static` and are in no function.
 *
 * One Worker serves every page rather than one per page. Pages share their
 * layouts, What and the renderer, so a Worker per page would upload that
 * whole stack once per page, multiply the deploy's uploads and scripts by the
 * page count, and cold-start each page on its own. The cost is that every
 * page shares one script-size budget and one cold start, and one page with a
 * heavy dependency weighs on all of them. A page that needs its own resources
 * can say `compute: { class: 'dedicated' }`.
 *
 * Each bundle is built like the Cloudflare adapter's page module
 * (`bundleNeutralModule`), What and core inlined, except that the Node
 * built-ins workerd provides under `nodejs_compat` are left to it: the
 * platform always sets that flag. What a Worker cannot run never fails the
 * build, which still serves everything from Node. It stays on the hot server
 * instead, as narrowly as can be told apart: one page, or the actions. Pages
 * and actions whose code a request can reach generates code from strings stay
 * there too (code-generation.ts). Middleware a Worker cannot load takes the
 * server pages with it, and an API route it may match answers 503 rather than
 * run without it. One warning says what and why.
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { Metafile } from 'esbuild';
import { parseStaticObjectExport } from '@celsian/vura-compiler';
import { ACTION_ENDPOINT, pageComputeClass, type FunctionArtifact } from '@celsian/vura-contract';
import type { PageRoute, RouteManifest } from './manifest.js';
import { bundleNeutralModule, generatePagesModuleSource, pageDegradations, pagesRuntimeShimContents, relativeSpecifier } from './adapter-pages.js';
import { coreModuleExt, serverlessRevalidateStubs } from './runtime-shim.js';
import { checkSecurityConfig, resolveSecurityHeaders, securityHeadersSource, type SecurityConfig } from './security-headers.js';
import { HOOK_HELPERS_SOURCE, RUN_API_REQUEST_SOURCE } from './hooks.js';
import { PARSE_BODY_SOURCE } from './body-parser.js';
import { QUERY_FROM_URL_SOURCE } from './match.js';
import { hashKey, type BuildCache } from './build-cache.js';
import { onlyDeclared, requestTimeCodeGeneration, type CodeGenerationUse } from './code-generation.js';
import { compileMatcher, INTERNAL_PREFIXES } from './runtime/middleware.js';

export const PAGES_FUNCTION = 'vura_pages';
export const ACTIONS_FUNCTION = 'vura_actions';
export const MIDDLEWARE_FUNCTION = 'vura_middleware';
/**
 * Where the generated sources go, under `dist/functions/`. Not inside a
 * function's directory: the platform uploads every `.js` and `.mjs` file there
 * as a module, and a source importing `@celsian/vura-core` has nothing to
 * resolve it against in a Worker.
 */
export const FUNCTION_SOURCES_DIR = '_sources';
/** The core internals a generated entry imports; a project's modules cannot reach them. */
const FUNCTION_RUNTIME = 'vura:function-runtime';
/** Celsian's default bodyLimit, which the Node server applies to /__vura/action. */
const DEFAULT_BODY_LIMIT = 1024 * 1024;

/**
 * The built-ins workerd loads under `nodejs_compat`, without `node:`. Imports
 * of these are left for workerd to provide. Some only throw once called, as
 * `child_process` does. workerd has no `node:sqlite`, `node:sea`, `node:ffi`
 * or `node:test`, so a module importing one stays on the hot server.
 * serverless-functions-workerd.test.ts loads every one of these in workerd.
 */
export const WORKER_NODE_BUILTINS: readonly string[] = [
  'assert', 'assert/strict', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants',
  'crypto', 'dgram', 'diagnostics_channel', 'dns', 'dns/promises', 'domain', 'events', 'fs', 'fs/promises',
  'http', 'http2', 'https', 'inspector', 'inspector/promises', 'module', 'net', 'os', 'path', 'path/posix',
  'path/win32', 'perf_hooks', 'process', 'punycode', 'querystring', 'readline', 'readline/promises', 'repl',
  'stream', 'stream/consumers', 'stream/promises', 'stream/web', 'string_decoder', 'sys', 'timers',
  'timers/promises', 'tls', 'trace_events', 'tty', 'url', 'util', 'util/types', 'v8', 'vm', 'wasi',
  'worker_threads', 'zlib',
];

/** Server pages that render in the pages function: every one that did not ask for dedicated compute. */
export function serverlessPagesOf(manifest: RouteManifest): PageRoute[] {
  return manifest.pages.filter(page => page.mode === 'server' && pageComputeClass(page) === 'function');
}

function functionRuntimeSource(corePackageDir: string): string {
  const ext = (mod: string) => coreModuleExt(mod, corePackageDir);
  return [
    `export { createMiddlewareRunner, respondWithMiddleware, middlewareDecision, internalErrorResponse } from './runtime/middleware.${ext('runtime/middleware')}';`,
    `export { registerActionModules, dispatchAction, issueActionToken } from './runtime/actions.${ext('runtime/actions')}';`,
  ].join('\n');
}

function middlewareImport(manifest: RouteManifest, projectRoot: string, sourceDir: string): string {
  return manifest.middleware
    ? `import * as middlewareModule from '${relativeSpecifier(sourceDir, join(projectRoot, manifest.middleware))}';`
    : 'const middlewareModule = null;';
}

function securityHeaders(security?: SecurityConfig): string {
  return securityHeadersSource(resolveSecurityHeaders(checkSecurityConfig(security, 'vura.config security')));
}

/** A Worker's fetch around `handle`: an error nothing else caught gets the Node server's 500. */
const FETCH_EXPORT = `export default {
  async fetch(request) {
    try {
      return withSecurityHeaders(await handle(request));
    } catch (error) {
      return withSecurityHeaders(internalErrorResponse(error));
    }
  },
};
`;

/** The pages function's entry: middleware, then the page renderer, then the default security headers. */
export function generatePagesFunctionSource(manifest: RouteManifest, projectRoot: string, sourceDir: string, security?: SecurityConfig): string {
  return `// Generated by vura build: hand-edits are overwritten on the next build.
import { handlePage } from './${PAGES_FUNCTION}.pages.mjs';
import { createMiddlewareRunner, respondWithMiddleware, internalErrorResponse } from '${FUNCTION_RUNTIME}';
${middlewareImport(manifest, projectRoot, sourceDir)}
${securityHeaders(security)}

const middleware = createMiddlewareRunner(middlewareModule);

function handle(request) {
  return respondWithMiddleware(middleware, request, handlePage);
}

${FETCH_EXPORT}`;
}

/**
 * The actions function's entry. The Node server mounts /__vura/action on its
 * API app, so the global hooks run around it there and run around it here,
 * through the same generated lifecycle the API functions use. Middleware does
 * not: it skips /__vura/ on every target. The body is capped as Celsian caps
 * it on Node, at `bodyLimit` bytes (0 for none), before anything reads it.
 */
export function generateActionsFunctionSource(
  manifest: RouteManifest,
  projectRoot: string,
  sourceDir: string,
  globalHooksFile?: string | null,
  security?: SecurityConfig,
  bodyLimit = DEFAULT_BODY_LIMIT,
): string {
  const actions = manifest.actions ?? [];
  const imports = actions.map((mod, i) =>
    `import * as _action${i} from '${relativeSpecifier(sourceDir, join(projectRoot, mod.filePath))}';`);
  const registry = actions.map((mod, i) => `  ${JSON.stringify(mod.moduleId)}: _action${i},`);
  return `// Generated by vura build: hand-edits are overwritten on the next build.
import { registerActionModules, dispatchAction, issueActionToken, internalErrorResponse } from '${FUNCTION_RUNTIME}';
${imports.join('\n')}
${globalHooksFile ? `import * as globalHooksMod from '${relativeSpecifier(sourceDir, join(projectRoot, globalHooksFile))}';` : 'const globalHooksMod = {};'}
${securityHeaders(security)}

registerActionModules({
${registry.join('\n')}
});

${PARSE_BODY_SOURCE}

${QUERY_FROM_URL_SOURCE}

${HOOK_HELPERS_SOURCE}

// The actions endpoint declares no schema, so runApiRequest never validates.
function validateRequest() { return null; }

${RUN_API_REQUEST_SOURCE}

const lifecycleHooks = mergeHooks(normalizeHooks(globalHooksMod), normalizeHooks({}));

function actionRequest(req) {
  const headers = {};
  req.headers.forEach((value, key) => { headers[key.toLowerCase()] = value; });
  return { method: req.method, headers, body: req.parsedBody, url: req.url };
}

const handlers = {
  GET(req, reply) {
    const outcome = issueActionToken(actionRequest(req));
    if (outcome.setCookie) reply.header('set-cookie', outcome.setCookie);
    return reply.header('cache-control', 'no-store').status(outcome.status).json(outcome.body);
  },
  async POST(req, reply) {
    const outcome = await dispatchAction(actionRequest(req), { errorMode: 'production' });
    return reply.header('cache-control', 'no-store').status(outcome.status).json(outcome.body);
  },
};

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const BODY_LIMIT = ${bodyLimit};

// Celsian's 413 on the Node server, word for word.
function payloadTooLarge(received) {
  return json(413, {
    error: 'Payload Too Large: request body exceeds the ' + BODY_LIMIT + ' byte limit (received at least ' + received + ' bytes). ' +
      'Raise it with createApp({ bodyLimit: <bytes> }) or lower the payload size.',
    statusCode: 413,
    code: 'PAYLOAD_TOO_LARGE',
  });
}

// The request with its body read up to BODY_LIMIT bytes, or the 413: by the
// declared length first, then as the bytes arrive, never the whole body.
async function limitBody(request) {
  if (BODY_LIMIT <= 0 || !request.body) return request;
  const declared = parseInt(request.headers.get('content-length') || '', 10);
  if (declared > BODY_LIMIT) return payloadTooLarge(declared);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > BODY_LIMIT) {
      reader.cancel().catch(() => {});
      return payloadTooLarge(total);
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return new Request(request.url, { method: request.method, headers: request.headers, body });
}

async function handle(request) {
  const url = new URL(request.url);
  if (url.pathname !== ${JSON.stringify(ACTION_ENDPOINT)}) return json(404, { error: 'Not Found' });
  const handlerFn = handlers[request.method.toUpperCase()];
  if (!handlerFn) return json(405, { error: 'Method Not Allowed' });

  const req = await limitBody(request);
  if (req instanceof Response) return req;
  const body = await parseBody(req);
  Object.defineProperties(req, {
    params: { value: {}, writable: true, configurable: true, enumerable: true },
    query: { value: queryFromUrl(url), writable: true, configurable: true, enumerable: true },
    parsedBody: { value: body, writable: true, configurable: true, enumerable: true },
    body: { get() { return req.parsedBody; }, set(value) { req.parsedBody = value; }, configurable: true },
  });

  const outcome = await runApiRequest(req, handlerFn, lifecycleHooks, undefined, null);
  if (outcome.result instanceof Response) return outcome.result;
  if (outcome.body !== null) return new Response(outcome.body, { status: outcome.statusCode, headers: outcome.headers });
  return new Response(null, { status: 204 });
}

${FETCH_EXPORT}`;
}

/** The middleware function's entry, for an edge serving a static file. */
export function generateMiddlewareFunctionSource(manifest: RouteManifest, projectRoot: string, sourceDir: string, security?: SecurityConfig): string {
  return `// Generated by vura build: hand-edits are overwritten on the next build.
import { createMiddlewareRunner, middlewareDecision } from '${FUNCTION_RUNTIME}';
${middlewareImport(manifest, projectRoot, sourceDir)}
${securityHeaders(security)}

const middleware = createMiddlewareRunner(middlewareModule);

export default {
  async fetch(request) {
    const decision = await middlewareDecision(middleware, request);
    // A middleware answer reaches the visitor as it is; a 'next' only carries headers.
    return decision.headers.get('x-vura-middleware') === 'respond' ? withSecurityHeaders(decision) : decision;
  },
};
`;
}

/** `middleware.js` for an API function: `withMiddleware(request, handle)`, with the Node server's 500 on an error. */
export function generateApiMiddlewareSource(manifest: RouteManifest, projectRoot: string, sourceDir: string): string {
  return `// Generated by vura build: hand-edits are overwritten on the next build.
import { createMiddlewareRunner, respondWithMiddleware, internalErrorResponse } from '${FUNCTION_RUNTIME}';
${middlewareImport(manifest, projectRoot, sourceDir)}

const middleware = createMiddlewareRunner(middlewareModule);

export async function withMiddleware(request, next) {
  try {
    return await respondWithMiddleware(middleware, request, next);
  } catch (error) {
    return internalErrorResponse(error);
  }
}
`;
}

/**
 * The API functions' middleware.js when the middleware cannot run in a
 * Worker. A path its literal matcher rules out runs as API functions ran
 * before middleware, and so does every path the middleware never sees. Any
 * other path answers 503: the middleware may guard it, and a Worker must not
 * serve it unguarded. With no literal matcher, that is every other path. The
 * manifest places the middleware on the hot server (`resolveMiddlewarePlacement`
 * gives `dedicated`), for a platform to serve those routes there instead.
 */
function middlewareUnavailableSource(matcher: string[] | undefined): string {
  return `// Generated by vura build: src/middleware cannot run in a Worker (see the
// build's warning), so a path it may match answers 503 rather than run unguarded.
const MATCHERS = ${matcher ? `[${matcher.map(pattern => String(compileMatcher(pattern).regex)).join(', ')}]` : 'null'};
const SKIPPED = ${JSON.stringify(INTERNAL_PREFIXES)};

export function withMiddleware(request, next) {
  const { pathname } = new URL(request.url);
  if (SKIPPED.some(prefix => pathname.startsWith(prefix)) || (MATCHERS && !MATCHERS.some(regex => regex.test(pathname)))) return next(request);
  return new Response(JSON.stringify({ error: 'Service Unavailable' }), {
    status: 503,
    headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' },
  });
}
`;
}

const REST = '*';
const ONE = ':';
/** A route or matcher pattern as segments: a literal, ONE for any one segment, REST for any number. */
function segmentsOf(pattern: string): string[] {
  return pattern.split('/').filter(Boolean).map(segment =>
    /^(?:\*\w*|:\w+\*)$/.test(segment) ? REST : /[:*]/.test(segment) ? ONE : segment);
}

/** Whether some path fits both segment lists. Errs toward yes. */
function mayOverlap(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return [...a, ...b].every(segment => segment === REST);
  if (a[0] === REST) return mayOverlap(a.slice(1), b) || mayOverlap(a, b.slice(1));
  if (b[0] === REST) return mayOverlap(b, a);
  return (a[0] === ONE || b[0] === ONE || a[0] === b[0]) && mayOverlap(a.slice(1), b.slice(1));
}

/**
 * Bundle generated function sources into self-contained Worker modules, in
 * one esbuild call. `process.env.NODE_ENV` is defined as production: a Worker
 * has no environment of its own to say so, and core's error formatting would
 * otherwise send development detail, stacks included, to every visitor.
 */
export function bundleFunctionSource(options: {
  entries: Array<{ sourcePath: string; outfile: string }>;
  outdir?: string;
  projectRoot: string;
  corePackageDir: string;
  write?: boolean;
}): Promise<Metafile | undefined> {
  return bundleNeutralModule({
    ...options,
    shim: pagesRuntimeShimContents(options.corePackageDir) + serverlessRevalidateStubs('Vura serverless functions') + '\n',
    virtualModules: { [FUNCTION_RUNTIME]: functionRuntimeSource(options.corePackageDir) },
    define: { 'process.env.NODE_ENV': '"production"' },
    nodeBuiltins: WORKER_NODE_BUILTINS,
    collectInputs: true,
    quiet: true,
  });
}

export interface PlatformFunctionsResult {
  /**
   * The manifest's `functions` table: what was written. Undefined when the app
   * has no server page, action or middleware, so there was nothing to emit.
   */
  functions: FunctionArtifact[] | undefined;
  /** Every file written under the functions directory. */
  written: string[];
}

type UnitKey = 'pages' | 'actions' | 'middleware' | 'api-middleware';
interface Unit { key: UnitKey; sourcePath: string; outfile: string }

/** The first thing esbuild, or anything else, said about a failure, on one line. */
function firstError(error: unknown): string {
  const first = (error as { errors?: Array<{ text: string; location?: { file: string; line: number } | null }> }).errors?.[0];
  if (first) return first.location ? `${first.text} (${first.location.file}:${first.location.line})` : first.text;
  return (error instanceof Error ? error.message : String(error)).split('\n')[0]!;
}

/**
 * The patterns of the middleware's `config.matcher`, when its source states
 * them as literals and never reads `config` again. The runtime reads
 * `config.matcher` after the module ran, so `config.matcher.push(...)` or
 * `Object.assign(config, ...)` makes it match more than the literal says.
 * Without a literal matcher, the middleware may run on any path.
 */
async function readMatcher(source: string, filePath: string): Promise<string[] | undefined> {
  let patterns: unknown;
  try {
    const matcher = parseStaticObjectExport(source, 'config', 'middleware config')?.matcher;
    patterns = typeof matcher === 'string' ? [matcher] : matcher;
  } catch {
    return undefined;
  }
  if (!Array.isArray(patterns) || patterns.length === 0 || !patterns.every(p => typeof p === 'string' && p.startsWith('/'))) return undefined;
  return await onlyDeclared(source, 'config', filePath) ? patterns as string[] : undefined;
}

/** A page that says `compute: { class: 'function' }`, which keeps it in the pages function over the code generation check. */
function saysFunction(page: PageRoute): boolean {
  const compute = page.config.compute;
  return typeof compute === 'object' && compute !== null && (compute as { class?: unknown }).class === 'function';
}

/** A page `compute` schema 1 does not define, such as `{ class: 'hot' }`. `pageComputeClass` keeps such a page on the hot server. */
function hasUnknownCompute(page: PageRoute): boolean {
  const compute = page.config.compute;
  if (compute === undefined) return false;
  if (compute === null || typeof compute !== 'object' || Array.isArray(compute)) return true;
  const computeClass = (compute as { class?: unknown }).class;
  return computeClass !== undefined && computeClass !== 'function' && computeClass !== 'dedicated';
}

/** Every input reachable from `roots` through the bundle's import graph. */
function reachable(meta: Metafile, roots: string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const key = stack.pop()!;
    if (seen.has(key) || !meta.inputs[key]) continue;
    seen.add(key);
    for (const imported of meta.inputs[key]!.imports) if (!imported.external) stack.push(imported.path);
  }
  return seen;
}

/**
 * Write and bundle the pages, actions and middleware functions a manifest
 * calls for, and each API function's middleware.js.
 */
export async function emitPlatformFunctions(options: {
  manifest: RouteManifest;
  projectRoot: string;
  outDir: string;
  corePackageDir: string;
  globalHooksFile?: string | null;
  security?: SecurityConfig;
  /** `api.bodyLimit`, already checked: bytes, or 0 for none. Celsian's 1 MiB when unset. */
  bodyLimit?: number;
  /** API functions, by directory name and route pattern, each to receive a middleware.js. */
  apiFunctions?: Array<{ name: string; pattern: string }>;
  cache?: BuildCache;
}): Promise<PlatformFunctionsResult> {
  const { manifest, projectRoot, outDir, corePackageDir, security, cache } = options;
  const functionsDir = join(outDir, 'functions');
  const sourceDir = join(functionsDir, FUNCTION_SOURCES_DIR);
  const metaKey = (file: string) => relative(projectRoot, file).split(sep).join('/');
  const notes: string[] = [];
  // Warnings that leave nothing out, cached with the stage and printed again on a hit.
  const warnings: string[] = [];
  let complete = true;
  const leaveOut = (note: string) => { notes.push(note); complete = false; };

  for (const page of manifest.pages.filter(candidate => candidate.mode === 'server' && hasUnknownCompute(candidate))) {
    notes.push(`${page.filePath} stays on the hot server: its compute ${JSON.stringify(page.config.compute)} is not { class: 'function' } or { class: 'dedicated' }.`);
  }

  let pages = serverlessPagesOf(manifest);
  const actions = manifest.actions ?? [];
  const apiFunctions = manifest.middleware ? options.apiFunctions ?? [] : [];
  if (pages.length === 0 && actions.length === 0 && !manifest.middleware) {
    report(notes);
    return { functions: undefined, written: [] };
  }

  await mkdir(sourceDir, { recursive: true });
  const written: string[] = [];
  const sources: Array<[string, string]> = [];
  const units: Unit[] = [];
  const unit = (key: UnitKey, source: string, code: string, outfile: string) => {
    sources.push([source, code]);
    units.push({ key, sourcePath: join(sourceDir, source), outfile });
  };
  const pagesModule = join(sourceDir, `${PAGES_FUNCTION}.pages.mjs`);
  if (pages.length > 0) {
    sources.push([`${PAGES_FUNCTION}.pages.mjs`, generatePagesModuleSource(pages, projectRoot, sourceDir)]);
    unit('pages', `${PAGES_FUNCTION}.mjs`, generatePagesFunctionSource(manifest, projectRoot, sourceDir, security), join(functionsDir, PAGES_FUNCTION, 'index.js'));
  }
  if (actions.length > 0) {
    unit('actions', `${ACTIONS_FUNCTION}.mjs`, generateActionsFunctionSource(manifest, projectRoot, sourceDir, options.globalHooksFile, security, options.bodyLimit),
      join(functionsDir, ACTIONS_FUNCTION, 'index.js'));
  }
  if (manifest.middleware) {
    unit('middleware', `${MIDDLEWARE_FUNCTION}.mjs`, generateMiddlewareFunctionSource(manifest, projectRoot, sourceDir, security), join(functionsDir, MIDDLEWARE_FUNCTION, 'index.js'));
  }
  if (apiFunctions.length > 0) {
    unit('api-middleware', 'api-middleware.mjs', generateApiMiddlewareSource(manifest, projectRoot, sourceDir), join(sourceDir, 'api-middleware.bundle.js'));
  }
  for (const [file, code] of sources) {
    await writeFile(join(sourceDir, file), code);
    written.push(join(sourceDir, file));
  }

  const matcher = manifest.middleware ? await readMatcher(await readFile(join(projectRoot, manifest.middleware), 'utf8').catch(() => ''), manifest.middleware) : undefined;
  const pagesArtifact = (): FunctionArtifact =>
    ({ name: PAGES_FUNCTION, kind: 'pages', routes: pages.map(page => ({ pattern: page.urlPattern, methods: ['GET', 'HEAD'] })) });
  const artifacts: Record<Exclude<UnitKey, 'api-middleware'>, () => FunctionArtifact> = {
    pages: pagesArtifact,
    actions: () => ({ name: ACTIONS_FUNCTION, kind: 'actions', routes: [{ pattern: ACTION_ENDPOINT, methods: ['GET', 'POST'] }] }),
    middleware: () => ({ name: MIDDLEWARE_FUNCTION, kind: 'middleware', routes: [], ...(matcher ? { matcher } : {}) }),
  };
  const middlewareOutputs = apiFunctions.map(fn => `${fn.name}/middleware.js`);
  const tableOf = (ok: Set<UnitKey>) => (['pages', 'actions', 'middleware'] as const).filter(key => ok.has(key)).map(key => artifacts[key]());

  const key = cache ? hashKey([cache.envKey, 'platform-functions:2', ...sources.flat(), ...apiFunctions.flatMap(fn => [fn.name, fn.pattern])]) : '';
  const hit = cache ? await cache.tryRestoreStage<{ functions: FunctionArtifact[]; warnings: string[] }>('platform-functions', key, functionsDir, outDir) : null;
  if (hit) {
    const { functions } = hit.meta;
    report([...notes, ...hit.meta.warnings, ...isrNotes(manifest, functions)]);
    return { functions, written: [...written, ...functions.map(fn => join(functionsDir, fn.name, 'index.js')), ...middlewareOutputs.map(file => join(functionsDir, file))] };
  }

  // One esbuild call for everything, as for every other bundle kind. Only a
  // failure splits it, to find what cannot be bundled and keep the rest.
  const meta: Metafile = { inputs: {}, outputs: {} };
  const ok = new Set<UnitKey>();
  const bundle = async (list: Unit[], write = true) => {
    const result = await bundleFunctionSource({ entries: list, outdir: functionsDir, projectRoot, corePackageDir, write });
    Object.assign(meta.inputs, result?.inputs);
    Object.assign(meta.outputs, result?.outputs);
  };
  const attempt = async (list: Unit[]) => {
    if (list.length === 0) return null;
    try {
      await bundle(list);
      for (const item of list) ok.add(item.key);
      return null;
    } catch (error) {
      return firstError(error);
    }
  };
  const byKey = (k: UnitKey) => units.filter(item => item.key === k);
  let middlewareProblem: string | null = null;
  let pagesProblem: string | null = null;
  if (await attempt(units) !== null) {
    middlewareProblem = await attempt([...byKey('middleware'), ...byKey('api-middleware')]);
    const actionsProblem = await attempt(byKey('actions'));
    if (actionsProblem) leaveOut(`server actions (${actions.map(mod => mod.filePath).join(', ')}) stay on the hot server: ${actionsProblem}.`);
    if (!middlewareProblem && pages.length > 0) pagesProblem = await attempt(byKey('pages'));
    if (pagesProblem) {
      let probes = 0;
      const probe = async (subset: PageRoute[]) => {
        const sourcePath = join(sourceDir, `.probe-${probes++}.mjs`);
        await writeFile(sourcePath, generatePagesModuleSource(subset, projectRoot, sourceDir));
        try {
          await bundleFunctionSource({ entries: [{ sourcePath, outfile: join(sourceDir, 'probe.js') }], projectRoot, corePackageDir, write: false });
        } finally {
          await rm(sourcePath, { force: true });
        }
      };
      const failing = await unbundleablePages(pages, probe);
      for (const { page, reason } of failing) leaveOut(`${page.filePath} stays on the hot server: ${reason}.`);
      if (failing.length > 0) {
        pages = pages.filter(page => !failing.some(f => f.page === page));
        await writeFile(pagesModule, generatePagesModuleSource(pages, projectRoot, sourceDir));
        pagesProblem = pages.length > 0 ? await attempt(byKey('pages')) : null;
      }
    }
  }

  // Bundled is not yet runnable: a Worker refuses code generation once a
  // request runs (code-generation.ts). Find whose code a request reaches it
  // from, by the import graph, and leave that out.
  const usesIn = async (item: Unit): Promise<CodeGenerationUse[]> => {
    if (!ok.has(item.key)) return [];
    const inputs = new Set(Object.keys(meta.outputs[metaKey(item.outfile)]?.inputs ?? {}));
    try {
      return await requestTimeCodeGeneration(await readFile(item.outfile, 'utf8'), inputs);
    } catch (error) {
      warnings.push(`${metaKey(item.outfile)} could not be checked for code generation: ${firstError(error)}.`);
      return [];
    }
  };
  const describe = (uses: CodeGenerationUse[]) =>
    `${[...new Set(uses.map(use => use.use))].join(', ')} where a request can run it (${[...new Set(uses.map(use => use.file ?? 'generated code'))].join(', ')}), which workerd refuses after startup`;
  const graphOf = (files: string[]) => reachable(meta, files.map(file => file.split('\\').join('/')));
  const middlewareGraph = manifest.middleware ? graphOf([manifest.middleware]) : new Set<string>();
  for (const item of byKey('middleware')) {
    const uses = await usesIn(item);
    // Only a warning. The code may never run, and switching the middleware
    // off would leave the routes it guards unguarded or unavailable.
    if (uses.length > 0) warnings.push(`${manifest.middleware} uses ${describe(uses)}. It still runs in the Worker functions, where a request that reaches that code answers 500.`);
  }
  for (const item of byKey('actions')) {
    const uses = await usesIn(item);
    if (uses.length === 0) continue;
    ok.delete('actions');
    leaveOut(`server actions (${actions.map(mod => mod.filePath).join(', ')}) stay on the hot server: they use ${describe(uses)}.`);
  }
  const pagesUnit = byKey('pages')[0];
  const pageGraphs = new Map(pages.map(page => [page, graphOf([page.filePath, ...page.layouts ?? []])]));
  const fromPage = (file: string | null) => file !== null && [...pageGraphs.values()].some(graph => graph.has(file));
  const kept = new Set<PageRoute>();
  while (pagesUnit && !middlewareProblem) {
    // The middleware's own uses were reported above. A use no page's imports
    // reach, as in generated code, is every page's.
    const uses = (await usesIn(pagesUnit)).filter(use => fromPage(use.file) || !middlewareGraph.has(use.file ?? ''));
    const flagged = new Map<PageRoute, CodeGenerationUse[]>();
    for (const page of pages) {
      const own = uses.filter(use => !fromPage(use.file) || pageGraphs.get(page)!.has(use.file!));
      if (own.length === 0 || kept.has(page)) continue;
      if (!saysFunction(page)) {
        flagged.set(page, own);
        continue;
      }
      kept.add(page);
      warnings.push(`${page.filePath} uses ${describe(own)}. It stays in ${PAGES_FUNCTION} because it says compute: { class: 'function' }.`);
    }
    if (flagged.size === 0) break;
    ok.delete('pages');
    for (const [page, own] of flagged) leaveOut(`${page.filePath} stays on the hot server: it uses ${describe(own)}.`);
    pages = pages.filter(page => !flagged.has(page));
    if (pages.length === 0) break;
    await writeFile(pagesModule, generatePagesModuleSource(pages, projectRoot, sourceDir));
    pagesProblem = await attempt([pagesUnit]);
    if (pagesProblem) break;
  }

  if (middlewareProblem) {
    for (const k of ['middleware', 'api-middleware', 'pages'] as const) ok.delete(k);
    const guarded = apiFunctions.filter(fn => !matcher || matcher.some(pattern => mayOverlap(segmentsOf(fn.pattern), segmentsOf(pattern)))).map(fn => fn.pattern);
    const listed = guarded.slice(0, 10).join(', ') + (guarded.length > 10 ? `, and ${guarded.length - 10} more` : '');
    const api = guarded.length > 0
      ? ` API routes it may match answer 503 on Workers rather than run unguarded, until a platform serves them from the hot server: ${listed}.`
      : apiFunctions.length > 0 ? ' It matches no API route, so API functions run as before.' : '';
    leaveOut(`${manifest.middleware} cannot run in a Worker: ${middlewareProblem}. Server pages stay on the hot server, and the manifest places the middleware there.${api}`);
  } else if (pagesProblem && pages.length > 0 && !ok.has('pages')) {
    leaveOut(`server pages (${pages.map(page => page.filePath).join(', ')}) stay on the hot server: ${pagesProblem}.`);
  }

  // What is left out is removed, never half-written into the output.
  for (const k of ['pages', 'actions', 'middleware'] as const) {
    if (byKey(k).length > 0 && !ok.has(k)) await rm(join(functionsDir, artifacts[k]().name), { recursive: true, force: true });
  }
  const apiMiddleware = byKey('api-middleware')[0];
  if (apiMiddleware) {
    const code = ok.has('api-middleware') ? await readFile(apiMiddleware.outfile) : middlewareUnavailableSource(matcher);
    await rm(apiMiddleware.outfile, { force: true });
    await Promise.all(middlewareOutputs.map(file => writeFile(join(functionsDir, file), code)));
  }

  const functions = tableOf(ok);
  report([...notes, ...warnings, ...isrNotes(manifest, functions)]);
  // Cached only when complete: what failed recorded no inputs, so a cached
  // partial result would never notice the fix.
  if (cache && complete) {
    void cache.saveStage('platform-functions', key, new Set(Object.keys(meta.inputs)), functionsDir, outDir,
      [...functions.map(fn => `${fn.name}/index.js`), ...middlewareOutputs], { functions, warnings });
  }
  return {
    functions,
    written: [...written, ...functions.map(fn => join(functionsDir, fn.name, 'index.js')), ...middlewareOutputs.map(file => join(functionsDir, file))],
  };
}

/** The pages that cannot be bundled, each with esbuild's first complaint, found by halving the set. */
async function unbundleablePages(pages: PageRoute[], probe: (pages: PageRoute[]) => Promise<void>): Promise<Array<{ page: PageRoute; reason: string }>> {
  try {
    await probe(pages);
    return [];
  } catch (error) {
    if (pages.length === 1) return [{ page: pages[0]!, reason: firstError(error) }];
    const half = Math.ceil(pages.length / 2);
    return (await Promise.all([unbundleablePages(pages.slice(0, half), probe), unbundleablePages(pages.slice(half), probe)])).flat();
  }
}

/** The Cloudflare adapter's ISR warning, for the pages the pages function serves. */
function isrNotes(manifest: RouteManifest, functions: FunctionArtifact[]): string[] {
  const served = new Set(functions.filter(fn => fn.kind === 'pages').flatMap(fn => fn.routes.map(route => route.pattern)));
  return pageDegradations({ ...manifest, pages: manifest.pages.filter(page => served.has(page.urlPattern)) }, `the ${PAGES_FUNCTION} Worker`)
    .map(warning => `${warning.replace(/^\[vura\] /, '')} Or mark a page compute: { class: 'dedicated' } to keep it on the hot server's ISR cache.`);
}

/** One warning for everything above, rather than one per failed bundle. */
function report(notes: string[]): void {
  if (notes.length === 0) return;
  console.warn(
    `[vura] Worker functions (dist/functions/vura_*):\n${notes.map(note => `  - ${note}`).join('\n')}\n` +
    '  The Node server serves all of it. A Node-only deployment can skip Worker functions with build: { workerFunctions: false } in vura.config.',
  );
}
