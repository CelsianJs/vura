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
 * `resolvePagePlacement`). Hybrid, static and client pages are files in
 * `dist/static` and are in no function.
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
 * (`bundleNeutralModule`): no Node built-ins, What and core inlined, so it
 * runs on workerd with or without `nodejs_compat`. A project whose pages or
 * actions cannot be bundled that way still builds for Node: the function is
 * not written, the build says why, and the manifest leaves those pages on the
 * hot server rather than pointing at a function that does not exist.
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ACTION_ENDPOINT, pageComputeClass, type FunctionArtifact } from '@celsian/vura-contract';
import type { PageRoute, RouteManifest } from './manifest.js';
import { bundleNeutralModule, generatePagesModuleSource, pagesRuntimeShimContents, relativeSpecifier } from './adapter-pages.js';
import { coreModuleExt, serverlessRevalidateStubs } from './runtime-shim.js';
import { checkSecurityConfig, resolveSecurityHeaders, securityHeadersSource, type SecurityConfig } from './security-headers.js';
import { HOOK_HELPERS_SOURCE, RUN_API_REQUEST_SOURCE } from './hooks.js';
import { PARSE_BODY_SOURCE } from './body-parser.js';
import { QUERY_FROM_URL_SOURCE } from './match.js';
import { hashKey, type BuildCache } from './build-cache.js';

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

/** Server pages that render in the pages function: every one that did not ask for dedicated compute. */
export function serverlessPagesOf(manifest: RouteManifest): PageRoute[] {
  return manifest.pages.filter(page => page.mode === 'server' && pageComputeClass(page) === 'function');
}

function functionRuntimeSource(corePackageDir: string): string {
  const ext = (mod: string) => coreModuleExt(mod, corePackageDir);
  return [
    `export { createMiddlewareRunner, respondWithMiddleware, middlewareDecision } from './runtime/middleware.${ext('runtime/middleware')}';`,
    `export { registerActionModules, dispatchAction, issueActionToken } from './runtime/actions.${ext('runtime/actions')}';`,
  ].join('\n');
}

function middlewareImport(manifest: RouteManifest, projectRoot: string, sourceDir: string): string {
  return manifest.middleware
    ? `import * as middlewareModule from '${relativeSpecifier(sourceDir, join(projectRoot, manifest.middleware))}';`
    : 'const middlewareModule = null;';
}

/** The pages function's entry: middleware, then the page renderer, then the default security headers. */
export function generatePagesFunctionSource(manifest: RouteManifest, projectRoot: string, sourceDir: string, security?: SecurityConfig): string {
  return `// Generated by vura build: hand-edits are overwritten on the next build.
import { handlePage } from './${PAGES_FUNCTION}.pages.mjs';
import { createMiddlewareRunner, respondWithMiddleware } from '${FUNCTION_RUNTIME}';
${middlewareImport(manifest, projectRoot, sourceDir)}
${securityHeadersSource(resolveSecurityHeaders(checkSecurityConfig(security, 'vura.config security')))}

const middleware = createMiddlewareRunner(middlewareModule);

export default {
  async fetch(request) {
    return withSecurityHeaders(await respondWithMiddleware(middleware, request, handlePage));
  },
};
`;
}

/**
 * The actions function's entry. The Node server mounts /__vura/action on its
 * API app, so the global hooks run around it there and run around it here,
 * through the same generated lifecycle the API functions use. Middleware does
 * not: it skips /__vura/ on every target.
 */
export function generateActionsFunctionSource(
  manifest: RouteManifest,
  projectRoot: string,
  sourceDir: string,
  globalHooksFile?: string | null,
  security?: SecurityConfig,
): string {
  const actions = manifest.actions ?? [];
  const imports = actions.map((mod, i) =>
    `import * as _action${i} from '${relativeSpecifier(sourceDir, join(projectRoot, mod.filePath))}';`);
  const registry = actions.map((mod, i) => `  ${JSON.stringify(mod.moduleId)}: _action${i},`);
  return `// Generated by vura build: hand-edits are overwritten on the next build.
import { registerActionModules, dispatchAction, issueActionToken } from '${FUNCTION_RUNTIME}';
${imports.join('\n')}
${globalHooksFile ? `import * as globalHooksMod from '${relativeSpecifier(sourceDir, join(projectRoot, globalHooksFile))}';` : 'const globalHooksMod = {};'}
${securityHeadersSource(resolveSecurityHeaders(checkSecurityConfig(security, 'vura.config security')))}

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

async function handle(request) {
  const url = new URL(request.url);
  if (url.pathname !== ${JSON.stringify(ACTION_ENDPOINT)}) return json(404, { error: 'Not Found' });
  const handlerFn = handlers[request.method.toUpperCase()];
  if (!handlerFn) return json(405, { error: 'Method Not Allowed' });

  const body = await parseBody(request);
  const req = request;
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

export default {
  async fetch(request) {
    return withSecurityHeaders(await handle(request));
  },
};
`;
}

/** The middleware function's entry, for an edge serving a static file. */
export function generateMiddlewareFunctionSource(manifest: RouteManifest, projectRoot: string, sourceDir: string, security?: SecurityConfig): string {
  return `// Generated by vura build: hand-edits are overwritten on the next build.
import { createMiddlewareRunner, middlewareDecision } from '${FUNCTION_RUNTIME}';
${middlewareImport(manifest, projectRoot, sourceDir)}
${securityHeadersSource(resolveSecurityHeaders(checkSecurityConfig(security, 'vura.config security')))}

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

/** `middleware.js` for an API function: `withMiddleware(request, handle)`. */
export function generateApiMiddlewareSource(manifest: RouteManifest, projectRoot: string, sourceDir: string): string {
  return `// Generated by vura build: hand-edits are overwritten on the next build.
import { createMiddlewareRunner, respondWithMiddleware } from '${FUNCTION_RUNTIME}';
${middlewareImport(manifest, projectRoot, sourceDir)}

const middleware = createMiddlewareRunner(middlewareModule);

export function withMiddleware(request, next) {
  return respondWithMiddleware(middleware, request, next);
}
`;
}

/**
 * Bundle one generated function source into a self-contained Worker module.
 * `process.env.NODE_ENV` is defined as production: a Worker has no
 * environment of its own to say so, and core's error formatting would
 * otherwise send development detail, stacks included, to every visitor.
 */
export function bundleFunctionSource(options: {
  entries: Array<{ sourcePath: string; outfile: string }>;
  outdir?: string;
  projectRoot: string;
  corePackageDir: string;
  collectInputs?: boolean;
}): Promise<string[]> {
  return bundleNeutralModule({
    ...options,
    shim: pagesRuntimeShimContents(options.corePackageDir) + serverlessRevalidateStubs('Vura serverless functions') + '\n',
    virtualModules: { [FUNCTION_RUNTIME]: functionRuntimeSource(options.corePackageDir) },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
}

export interface PlatformFunctionsResult {
  /** The manifest's `functions` table: only what was actually written. */
  functions: FunctionArtifact[];
  /** Every file written under the functions directory. */
  written: string[];
}

const FUNCTION_ORDER = [PAGES_FUNCTION, ACTIONS_FUNCTION, MIDDLEWARE_FUNCTION];

/**
 * Write and bundle the pages, actions and middleware functions a manifest
 * calls for. A function that fails to bundle is reported with the reason and
 * left out of the result, never half-written into it.
 */
export async function emitPlatformFunctions(options: {
  manifest: RouteManifest;
  projectRoot: string;
  outDir: string;
  corePackageDir: string;
  globalHooksFile?: string | null;
  security?: SecurityConfig;
  cache?: BuildCache;
}): Promise<PlatformFunctionsResult> {
  const { manifest, projectRoot, outDir, corePackageDir, security, cache } = options;
  const functionsDir = join(outDir, 'functions');
  const sourceDir = join(functionsDir, FUNCTION_SOURCES_DIR);
  const jobs: Array<{ artifact: FunctionArtifact; sources: Record<string, string> }> = [];

  const pages = serverlessPagesOf(manifest);
  if (pages.length > 0) {
    jobs.push({
      artifact: { name: PAGES_FUNCTION, kind: 'pages', routes: pages.map(page => ({ pattern: page.urlPattern, methods: ['GET', 'HEAD'] })) },
      sources: {
        [`${PAGES_FUNCTION}.pages.mjs`]: generatePagesModuleSource(pages, projectRoot, sourceDir),
        [`${PAGES_FUNCTION}.mjs`]: generatePagesFunctionSource(manifest, projectRoot, sourceDir, security),
      },
    });
  }
  if ((manifest.actions ?? []).length > 0) {
    jobs.push({
      artifact: { name: ACTIONS_FUNCTION, kind: 'actions', routes: [{ pattern: ACTION_ENDPOINT, methods: ['GET', 'POST'] }] },
      sources: { [`${ACTIONS_FUNCTION}.mjs`]: generateActionsFunctionSource(manifest, projectRoot, sourceDir, options.globalHooksFile, security) },
    });
  }
  if (manifest.middleware) {
    jobs.push({
      artifact: { name: MIDDLEWARE_FUNCTION, kind: 'middleware', routes: [] },
      sources: { [`${MIDDLEWARE_FUNCTION}.mjs`]: generateMiddlewareFunctionSource(manifest, projectRoot, sourceDir, security) },
    });
  }
  if (jobs.length === 0) return { functions: [], written: [] };

  // Sources first: they are this stage's cache key and, through the bundles'
  // metafiles, part of its recorded inputs.
  await mkdir(sourceDir, { recursive: true });
  const written: string[] = [];
  for (const { sources } of jobs) {
    for (const [file, code] of Object.entries(sources)) {
      await writeFile(join(sourceDir, file), code);
      written.push(join(sourceDir, file));
    }
  }
  const outputOf = (artifact: FunctionArtifact) => `${artifact.name}/index.js`;
  const key = cache ? hashKey([cache.envKey, 'platform-functions', ...jobs.flatMap(job => Object.entries(job.sources).flat())]) : '';
  const hit = cache ? await cache.tryRestoreStage<FunctionArtifact[]>('platform-functions', key, functionsDir, outDir) : null;
  if (hit) {
    return { functions: hit.meta, written: [...written, ...hit.meta.map(artifact => join(functionsDir, outputOf(artifact)))] };
  }

  const inputs = new Set<string>();
  const functions: FunctionArtifact[] = [];
  const bundle = async (artifacts: FunctionArtifact[]) => {
    for (const input of await bundleFunctionSource({
      entries: artifacts.map(artifact => ({ sourcePath: join(sourceDir, `${artifact.name}.mjs`), outfile: join(functionsDir, outputOf(artifact)) })),
      outdir: functionsDir,
      projectRoot,
      corePackageDir,
      collectInputs: Boolean(cache),
    })) inputs.add(input);
    functions.push(...artifacts);
  };
  // One esbuild call for all of them, as for every other bundle kind. Only
  // when it fails is each bundled alone, to find which cannot be and keep
  // the rest.
  await bundle(jobs.map(job => job.artifact)).catch(() => Promise.all(jobs.map(({ artifact }) =>
    bundle([artifact]).catch(error => warnUnbundled(artifact, manifest, error)))));
  // Deterministic order, whatever order the bundles finished in.
  functions.sort((a, b) => FUNCTION_ORDER.indexOf(a.name) - FUNCTION_ORDER.indexOf(b.name));
  // Cached only when complete: a failed bundle recorded no inputs, so a cached
  // partial result would never notice the fix.
  if (cache && functions.length === jobs.length) {
    void cache.saveStage('platform-functions', key, inputs, functionsDir, outDir, functions.map(outputOf), functions);
  }
  return { functions, written: [...written, ...functions.map(artifact => join(functionsDir, outputOf(artifact)))] };
}

function warnUnbundled(artifact: FunctionArtifact, manifest: RouteManifest, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  const what = artifact.kind === 'pages'
    ? `server page(s) ${serverlessPagesOf(manifest).map(page => page.filePath).join(', ')}`
    : artifact.kind === 'actions'
      ? `server actions ${(manifest.actions ?? []).map(mod => mod.filePath).join(', ')}`
      : `middleware ${manifest.middleware}`;
  const consequence = artifact.kind === 'pages'
    ? "They stay on the hot server only. Mark a page that needs Node with `compute: { class: 'dedicated' }`, or move the Node-only work into an API route, to serve the rest serverless."
    : 'They run on the hot server only.';
  console.warn(
    `[vura] ${what} could not be bundled as a Worker function (${artifact.name}). ` +
    `Workers have no Node built-ins, so a module that imports one cannot run there. ${consequence}\n${detail}`,
  );
}


/** The API functions' middleware.js when the middleware cannot be bundled: refuse rather than skip it. */
const FAIL_CLOSED_MIDDLEWARE = `// Generated by vura build: src/middleware could not be bundled for Workers. See the build output.
export function withMiddleware() {
  return new Response(JSON.stringify({ error: 'Service Unavailable' }), { status: 503, headers: { 'content-type': 'application/json' } });
}
`;

/** Write the API functions' middleware source, and return where it is. */
export async function writeApiMiddlewareSource(manifest: RouteManifest, projectRoot: string, functionsDir: string): Promise<string> {
  const sourceDir = join(functionsDir, FUNCTION_SOURCES_DIR);
  await mkdir(sourceDir, { recursive: true });
  const sourcePath = join(sourceDir, 'api-middleware.mjs');
  await writeFile(sourcePath, generateApiMiddlewareSource(manifest, projectRoot, sourceDir));
  return sourcePath;
}

/**
 * Bundle the API functions' middleware.js once, for build() to copy into each.
 *
 * A middleware that cannot be bundled for Workers does not fail the build: a
 * Node deployment never loads these files. It is not skipped either, because
 * an API function that ran without it would skip whatever authorization the
 * middleware does. Each function answers 503 instead, and the build says why.
 * `complete` is false then, so a build cache does not keep the stand-in.
 */
export async function bundleApiMiddleware(options: {
  manifest: RouteManifest;
  sourcePath: string;
  projectRoot: string;
  corePackageDir: string;
  collectInputs?: boolean;
}): Promise<{ code: string | Uint8Array; inputs: string[]; complete: boolean }> {
  const outfile = `${options.sourcePath.slice(0, -'.mjs'.length)}.bundle.js`;
  try {
    const { sourcePath, projectRoot, corePackageDir, collectInputs } = options;
    const inputs = await bundleFunctionSource({ entries: [{ sourcePath, outfile }], projectRoot, corePackageDir, collectInputs });
    const code = await readFile(outfile);
    await rm(outfile, { force: true });
    return { code, inputs, complete: true };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(
      `[vura] middleware ${options.manifest.middleware} could not be bundled as a Worker module, so every API function in dist/functions answers 503 ` +
      'instead of running without it. Workers have no Node built-ins; the Node server is unaffected.\n' + detail,
    );
    return { code: FAIL_CLOSED_MIDDLEWARE, inputs: [], complete: false };
  }
}
