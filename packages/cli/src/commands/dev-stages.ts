/**
 * The request stages of the standalone `vura dev` server (middleware, tasks,
 * API routes, browser bundles, pages) and the API app serveApi serves. dev.ts
 * owns the server, the module caches and the rescan. A stage reads the server
 * through `DevContext` and one request, pinned to the generation of routes and
 * modules it arrived under, through `DevRequest`, and answers whether it
 * handled the request.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { matchDevPage } from '@celsian/vura-core/build';
import {
  matchPageRoute,
  matchApiPath,
  queryFromUrl,
  wrapDocument,
  DEFAULT_PAGE_TITLE,
  CLIENT_PAGE_SHELL,
  clientLayoutPayload,
  layoutExportsLoader,
  formatDevErrorHtml,
  parseNodeBody,
  reportError,
  runTaskOnce,
  createLocalChildDispatch,
  buildTaskEnvelope,
  isTaskAdminRequestAuthorized,
  taskNameFromPattern,
  taskRunConfig,
  readTaskDispatch,
  nodeToWebRequest,
  writeWebResponse,
  ACTION_ENDPOINT,
  createVuraRenderRoute,
  createVuraStreamRoute,
  isStreamingPage,
  createMiddlewareRunner,
  isSecurityHeader,
  compileRoutes,
  createApiApp,
  findGlobalHooksFile,
} from '@celsian/vura-core';
import type {
  getLogger,
  GlobalHooks,
  RuntimeApiRoute,
  PageRoute,
  CompiledPageRoute,
  RouteManifest,
  RuntimePage,
  MiddlewareModule,
  resolveSecurityHeaders,
} from '@celsian/vura-core';

type DevLogger = ReturnType<typeof getLogger>;
type PageConfig = Partial<Parameters<typeof wrapDocument>[1]>;
type PageMatch = NonNullable<ReturnType<typeof matchPageRoute>>;
type SecurityHeaders = ReturnType<typeof resolveSecurityHeaders>;

/** Loaded server modules, by route file. See startStandaloneServer. */
export interface ModuleCache {
  modules: Map<string, Promise<Record<string, unknown>>>;
  /** The source files each loaded bundle was built from. */
  inputs: Map<string, ReadonlySet<string>>;
}

/** Browser bundles for client and hybrid pages, by page file. */
export interface BrowserBundles {
  text: Map<string, string>;
  /** The source files each bundle was built from. */
  inputs: Map<string, ReadonlySet<string>>;
}

/** What the stages read from the server: fixed for its life. */
export interface DevContext {
  projectRoot: string;
  logger: DevLogger;
  /** The cached server module for a file, from the given generation's cache. */
  loadModule(filePath: string, cache: ModuleCache): Promise<Record<string, unknown>>;
  /** A client or hybrid page's browser bundle, from the given generation's cache. */
  bundleBrowserPage(page: PageRoute, cache: BrowserBundles): Promise<string>;
}

const browserScriptPath = (page: PageRoute): string =>
  '/_then/pages/' + page.filePath.replace(/^src\/pages\//, '').replace(/\.(tsx|jsx|ts|js)$/, '.js');

/**
 * The render callback for one page request.
 *
 * A hybrid page's browser bundle lives at a dev-server path that does not
 * exist at build time, so it is injected here rather than read off the page.
 *
 * Built per request, closing over the matched page, because the RuntimePage
 * handed to the renderer has its `mode` forced to `'server'` (dev SSRs every
 * non-client page per request, with no build output and no ISR in front of
 * it). A predicate reading the mode off *that* object can never see
 * `'hybrid'`, so it silently stopped injecting the bundle and every hybrid
 * page in dev rendered its markup and then never hydrated. The real mode
 * lives on the matched page, so that is what decides.
 */
const devRenderRouteFor = (page: PageRoute, reloadScript: string) =>
  createVuraRenderRoute({
    extraScripts: () => [...(page.mode === 'hybrid' ? [browserScriptPath(page)] : []), reloadScript],
  });

/**
 * The streaming counterpart, built from the same options as the string
 * renderer above so the two cannot disagree about which scripts a page gets.
 */
const devStreamRouteFor = (page: PageRoute, reloadScript: string) =>
  createVuraStreamRoute({
    extraScripts: () => [...(page.mode === 'hybrid' ? [browserScriptPath(page)] : []), reloadScript],
  });

/** A dev error page with the reload client, so a save recovers the tab. */
export const devErrorDocument = (html: string, reloadScript: string): string =>
  wrapDocument(html, { title: 'Vura — Development Error', meta: [], styles: [], scripts: [reloadScript], head: '' });

// Loader control-flow responses bypass the renderer's extraScripts option.
// Keep their original document/status while enabling recovery after a save.
function withReloadClient(html: string, reloadScript: string): string {
  if (html.includes(reloadScript)) return html;
  const script = `<script type="module" src="${reloadScript}"></script>`;
  return html.includes('</body>') ? html.replace('</body>', `${script}</body>`) : html + script;
}

/** One request, pinned to the generation of routes and modules it arrived under. */
export interface DevRequest {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  rewritten?: boolean;
  method: string;
  requestId: string;
  log: ReturnType<DevLogger['child']>;
  reloadScript: string;
  manifest: RouteManifest;
  modules: ModuleCache;
  bundles: BrowserBundles;
  apiApp: ReturnType<typeof createApiApp>;
  apiRoutes: ReturnType<typeof compileRoutes>;
  internalPaths: string[];
  actionIds: Set<string>;
  pages: CompiledPageRoute[];
}

// ── Middleware ──
// Loaded through the same cached loader as routes so an edit is picked up on
// the next request, and so module-level state in a middleware behaves the way
// it does in a route. `manifest.middleware` is refreshed by the fs-watcher
// rescan, so adding or deleting the file mid-session is picked up too.
export async function middlewareRunner(ctx: DevContext, forManifest: RouteManifest, cache: ModuleCache) {
  if (!forManifest.middleware) return createMiddlewareRunner(null);
  try {
    const mod = await ctx.loadModule(forManifest.middleware, cache);
    return createMiddlewareRunner(mod as MiddlewareModule);
  } catch (err) {
    // A syntax error in middleware must not take the whole dev server down,
    // and it must not silently disable the auth guard the developer is
    // relying on either. Say so, loudly, on every request until it is fixed.
    const error = err instanceof Error ? err : new Error(String(err));
    ctx.logger.error(`[vura] middleware failed to load: ${error.message}`);
    throw error;
  }
}

/**
 * Middleware, before static serving and routes: an auth guard has to be able
 * to keep a visitor away from a page, and a page may be a prerendered file.
 * True when the middleware answered or failed.
 */
export async function serveMiddleware(ctx: DevContext, scope: DevRequest, securityHeaders: SecurityHeaders): Promise<boolean> {
  const { req, res, url, method } = scope;
  let middlewareHeaders: Headers | undefined;
  try {
    const runner = await middlewareRunner(ctx, scope.manifest, scope.modules);
    if (runner.enabled) {
      const webReq = new Request(url.toString(), {
        method,
        headers: req.headers as Record<string, string>,
      });
      const outcome = await runner.run(webReq, url);
      if (outcome.response) {
        const response = new Response(outcome.response.body, outcome.response);
        response.headers.set('cache-control', 'private, no-store');
        await writeWebResponse(res, response);
        return true;
      }
      if (outcome.rewrittenRequest) {
        scope.url = new URL(outcome.rewrittenRequest.url);
        scope.rewritten = true;
        res.setHeader('cache-control', 'private, no-store');
      }
      middlewareHeaders = outcome.headers;
    }
    if (middlewareHeaders) {
      for (const [k, v] of middlewareHeaders) {
        if (!res.hasHeader(k) || isSecurityHeader(securityHeaders, k)) res.setHeader(k, v);
      }
    }
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    ctx.logger.error(`[vura] middleware request failed: ${error.message}`);
    const html = req.headers.accept?.includes('text/html');
    res.writeHead(500, { 'Content-Type': html ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' });
    const message = 'Middleware failed. See the dev server log.';
    res.end(html ? devErrorDocument(formatDevErrorHtml(error, '500 Middleware Error'), scope.reloadScript) : message);
    return true;
  }
  return false;
}

/** `GET /__tasks` lists the tasks; `POST /__tasks/<name>` runs one. Local requests only. */
export async function serveTasks(ctx: DevContext, scope: DevRequest): Promise<boolean> {
  const { req, res, url, method } = scope;
  if (url.pathname === '/__tasks' || url.pathname.startsWith('/__tasks/')) {
    if (!isTaskAdminRequestAuthorized(req.headers, req.socket?.remoteAddress)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden' }));
      return true;
    }
  }

  if (url.pathname === '/__tasks' && method === 'GET') {
    const taskRoutes = scope.manifest.api.filter(r => r.kind === 'task');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      tasks: taskRoutes.map(r => ({ name: r.urlPattern, config: r.config })),
    }));
    return true;
  }

  if (url.pathname.startsWith('/__tasks/') && method === 'POST') {
    const taskName = url.pathname.slice('/__tasks/'.length);
    const taskRoutes = scope.manifest.api.filter(r => r.kind === 'task');
    const taskRoute = taskRoutes.find(r =>
      taskNameFromPattern(r.urlPattern) === taskName
    );
    if (!taskRoute) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Task not found: ' + taskName }));
      return true;
    }
    try {
      const mod = await ctx.loadModule(taskRoute.filePath, scope.modules);
      if (typeof mod.POST !== 'function') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Task must export POST handler' }));
        return true;
      }
      const dispatch = readTaskDispatch(await parseNodeBody(req), req.headers);

      // Off-platform child dispatcher so `step.waitForTask` resolves the child
      // in-process during `vura dev` (no durable platform → waits run locally).
      const localChildDispatch = createLocalChildDispatch(async (childName) => {
        const childRoute = taskRoutes.find(r => taskNameFromPattern(r.urlPattern) === childName);
        return childRoute && { config: childRoute.config, module: await ctx.loadModule(childRoute.filePath, scope.modules) };
      });

      const runResult = await runTaskOnce({
        name: taskName,
        config: taskRunConfig(taskRoute.config),
        handler: mod.POST as (ctx: { attempt: number; input: unknown }) => unknown,
        inputSchema: dispatch.cron ? undefined : mod.input,
      }, {
        input: dispatch.input,
        runId: dispatch.runId,
        steps: dispatch.steps,
        hasPlatform: dispatch.platform ? true : undefined,
        localChildDispatch,
      });

      if (runResult.validationError) {
        res.writeHead(runResult.validationError.statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(runResult.validationError.body));
        return true;
      }

      // Additive envelope + legacy status/result for backward compatibility.
      const envelope = buildTaskEnvelope(taskName, runResult);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...envelope, status: runResult.status, ...(runResult.error !== undefined ? { error: runResult.error } : {}) }));
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      reportError(error, { method, path: url.pathname, requestId: scope.requestId }, ctx.logger);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
    return true;
  }
  return false;
}

/** API routes and internal endpoints, through the same Celsian app as production. False when no route matches the path. */
export async function serveApi(ctx: DevContext, scope: DevRequest): Promise<boolean> {
  const { req, res, url, method } = scope;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/__vura/')) {
    // Route-existence pre-check (method-agnostic): if no manifest API route
    // pattern matches this pathname, skip celsian entirely and fall through to
    // pages/404. This also correctly passes through intentional handler 404s —
    // if the route exists but returns 404, that response is delivered as-is.
    if (matchApiPath(scope.apiRoutes, url.pathname) || scope.internalPaths.includes(url.pathname)) {
      try {
        if (url.pathname === ACTION_ENDPOINT && method === 'POST') {
          const id = req.headers['x-vura-action'];
          if (typeof id === 'string' && !scope.actionIds.has(id)) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Action not found' }));
            return true;
          }
        }
        const webReq = nodeToWebRequest(req, url);
        let webRes = await scope.apiApp.handle(webReq);
        if (scope.rewritten) {
          webRes = new Response(webRes.body, webRes);
          webRes.headers.set('cache-control', 'private, no-store');
        }
        // A matched route's response is always delivered — including intentional
        // 404s from the handler. The pre-check above guarantees the route exists.
        await writeWebResponse(res, webRes);
        return true;
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        reportError(error, { method, path: url.pathname, requestId: scope.requestId }, ctx.logger);
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: error.message }));
        }
        return true;
      }
    }
    // No manifest route matched — fall through to pages/404.
  }
  return false;
}

/** A client or hybrid page's browser bundle, built on request at the `/_then/pages/*.js` path `vura build` writes it to. */
export async function serveBrowserBundle(ctx: DevContext, scope: DevRequest): Promise<boolean> {
  const { res, url, method } = scope;
  if (method === 'GET' && url.pathname.startsWith('/_then/pages/') && url.pathname.endsWith('.js')) {
    const target = scope.manifest.pages.find(
      p => (p.mode === 'client' || p.mode === 'hybrid') && browserScriptPath(p) === url.pathname,
    );
    if (target) {
      try {
        const code = await ctx.bundleBrowserPage(target, scope.bundles);
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(code);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        reportError(error, { method: 'GET', path: url.pathname, requestId: scope.requestId }, ctx.logger);
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'text/javascript' });
          res.end(`console.error(${JSON.stringify('[vura] client bundle failed: ' + error.message)});`);
        }
      }
      return true;
    }
  }
  return false;
}

/** A page render for GET and HEAD, through the production renderer. */
export async function servePage(ctx: DevContext, scope: DevRequest): Promise<boolean> {
  const { res, url, method } = scope;
  if (method === 'GET' || method === 'HEAD') {
    if (matchPageRoute(scope.pages, url.pathname)) {
      try {
        const pageMatch = await matchDevPage(scope.pages, url.pathname, file => ctx.loadModule(file, scope.modules));
        if (!pageMatch) return false;
        const mod = await ctx.loadModule(pageMatch.page.filePath, scope.modules);
        const Component = mod.default;
        const pageConfig = (mod.page ?? {}) as PageConfig;

        if (pageMatch.page.mode === 'client') {
          await serveClientShell(ctx, scope, pageMatch.page, pageConfig);
          return true;
        }

        if (typeof Component === 'function') {
          await renderPage(ctx, scope, pageMatch, mod);
          return true;
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        reportError(error, { method: 'GET', path: url.pathname, requestId: scope.requestId }, ctx.logger);
        scope.log.error(`page render error ${url.pathname}`, { error: error.message });
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store' });
          res.end(method === 'HEAD' ? '' : devErrorDocument(formatDevErrorHtml(error), scope.reloadScript));
        }
        return true;
      }
    }
  }
  return false;
}

/**
 * A client page renders entirely in the browser: the shell and its bundle.
 * SSR'ing it here would call hooks (useSignal, useState) outside a component
 * context and 500. Its layouts' loaders run as `vura build` runs them, with
 * no request, so a layout reads the same data here as in production.
 */
async function serveClientShell(ctx: DevContext, scope: DevRequest, page: PageRoute, pageConfig: PageConfig): Promise<void> {
  const { res, method } = scope;
  const layoutModules = await Promise.all(
    (page.layouts ?? []).map((layoutPath) =>
      layoutExportsLoader(ctx.projectRoot, layoutPath) ? ctx.loadModule(layoutPath, scope.modules) : undefined,
    ),
  );
  const html = wrapDocument(CLIENT_PAGE_SHELL, {
    title: pageConfig.title ?? DEFAULT_PAGE_TITLE,
    meta: pageConfig.meta ?? [],
    styles: pageConfig.styles ?? [],
    scripts: [...(pageConfig.scripts ?? []), browserScriptPath(page), scope.reloadScript],
    head: pageConfig.head ?? '',
    lang: pageConfig.lang,
    dir: pageConfig.dir,
    bodyEnd: await clientLayoutPayload(page, layoutModules),
  });
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store' });
  res.end(method === 'HEAD' ? '' : html);
}

/**
 * A server, static or hybrid page, rendered by the same function the
 * production server uses, so loaders, layout data, the payload and
 * notFound/redirect behave in `vura dev` as they do in a built app.
 */
async function renderPage(ctx: DevContext, scope: DevRequest, pageMatch: PageMatch, mod: Record<string, unknown>): Promise<void> {
  const { req, res, url, method } = scope;
  const layoutModules: Record<string, unknown>[] = [];
  for (const layoutPath of pageMatch.page.layouts ?? []) {
    layoutModules.push(await ctx.loadModule(layoutPath, scope.modules));
  }

  const runtimePage: RuntimePage = {
    ...pageMatch.page,
    // Dev renders every non-client page per request: there is no
    // build output to serve, and no ISR cache in front of it.
    mode: 'server' as const,
    config: { ...(pageMatch.page.config ?? {}), revalidate: undefined },
    // Bundled page and layout modules, imported at run time: their
    // shape is the page contract, which buildManifest checked.
    module: mod as RuntimePage['module'],
    layoutModules: layoutModules as RuntimePage['layoutModules'],
  };

  const webReq = new Request(url.toString(), {
    method,
    headers: req.headers as Record<string, string>,
  });

  // Streaming pages take the same route in dev as in production,
  // through the same helper and the same response writer. A dev
  // server that renders a streamed page as a string would hide
  // exactly the bugs streaming introduces.
  if (isStreamingPage(runtimePage)) {
    let streamed = await devStreamRouteFor(pageMatch.page, scope.reloadScript)({
      path: url.pathname,
      query: queryFromUrl(url),
      route: { path: url.pathname, page: { mode: 'server' as const }, vura: runtimePage },
      params: pageMatch.params,
      request: webReq,
    });
    streamed.headers.set('Cache-Control', 'private, no-store');
    if (method !== 'HEAD' && streamed.status >= 400 && streamed.body && streamed.headers.get('content-type')?.includes('text/html')) {
      const html = withReloadClient(await streamed.text(), scope.reloadScript);
      streamed.headers.delete('content-length');
      streamed = new Response(html, { status: streamed.status, statusText: streamed.statusText, headers: streamed.headers });
    }
    await writeWebResponse(res, streamed);
    return;
  }

  const result = await devRenderRouteFor(pageMatch.page, scope.reloadScript)({
    path: url.pathname,
    query: queryFromUrl(url),
    config: { mode: 'server' as const },
    route: { path: url.pathname, page: { mode: 'server' as const }, vura: runtimePage },
    params: pageMatch.params,
    request: webReq,
  });

  res.writeHead(result.status, {
    'Content-Type': 'text/html; charset=utf-8',
    ...(result.headers ?? {}),
    'Cache-Control': 'private, no-store',
  });
  res.end(method === 'HEAD' ? '' : result.status >= 400 ? withReloadClient(result.html, scope.reloadScript) : result.html);
  return;
}

/**
 * What buildStandaloneApiApp reads, beyond the stages' context. It builds the
 * API app serveApi serves: the project's routes, global hooks and server
 * actions on the same Celsian app the production server builds.
 */
export interface DevApiAppContext extends DevContext {
  /** vura.config `api.bodyLimit`. */
  bodyLimit?: number;
  /** Bundle every module not yet in the cache in one batch, then import them in order. */
  preloadModules(filePaths: readonly string[], cache: ModuleCache): Promise<void>;
}

/**
 * Build a CelsianApp from the GIVEN manifest by loading each non-task route
 * module via esbuild + dynamic import. Called on startup (initial manifest)
 * and on file changes (the freshly rescanned manifest). Takes the manifest
 * as a parameter — NOT the `manifest` closure variable — because the rescan
 * swaps `manifest` only after a successful rebuild; reading the closure here
 * would rebuild against the stale route set (deleted files would be
 * re-esbuilt and throw forever; added files would be missed).
 */
export async function buildStandaloneApiApp(ctx: DevApiAppContext, forManifest: RouteManifest, cache: ModuleCache): Promise<{
  app: ReturnType<typeof createApiApp>;
  compiledApiRoutes: ReturnType<typeof compileRoutes>;
  /**
   * Framework-owned paths under `/__vura/` that the app serves but that no
   * manifest route describes. The dispatch pre-check below matches against
   * the manifest, so without this list an internal endpoint is registered on
   * the app and then never reached.
   */
  internalPaths: string[];
  actionModules: Record<string, Record<string, unknown>>;
  actionIds: Set<string>;
}> {
  const hooksFile = findGlobalHooksFile(ctx.projectRoot);
  await ctx.preloadModules([
    ...forManifest.api.map((route) => route.filePath),
    ...(hooksFile ? [hooksFile] : []),
    ...(forManifest.actions ?? []).map((mod) => mod.filePath),
  ], cache);
  const routes: RuntimeApiRoute[] = [];
  for (const route of forManifest.api) {
    // Cached: HTTP handlers and websocket() must observe the SAME module
    // instance (module-level state is shared between them, as in prod).
    // Tasks need an initial committed instance too: a first dispatch after
    // a rejected edit must not lazily load that rejected source from disk.
    const mod = await ctx.loadModule(route.filePath, cache);
    if (route.kind === 'task') continue;
    routes.push({ ...route, module: mod });
  }

  let globalHooks: GlobalHooks | undefined;
  if (hooksFile) {
    const hooksMod = await ctx.loadModule(hooksFile, cache);
    const normalize = (v: unknown) =>
      v == null ? [] : Array.isArray(v) ? v : [v];
    globalHooks = {
      onRequest: normalize(hooksMod.onRequest) as GlobalHooks['onRequest'],
      onError: normalize(hooksMod.onError) as GlobalHooks['onError'],
      onResponse: normalize(hooksMod.onResponse) as GlobalHooks['onResponse'],
    };
  }

  // Inject a dev-only onError hook (appended after any user hooks) that prints
  // handler errors to the terminal via reportError so they aren't swallowed by
  // celsian's logger:false + 500 JSON response.
  const devErrorHook = (err: unknown, req: { url?: string; raw?: { url?: string } } | undefined) => {
    const path: string = req?.url ?? req?.raw?.url ?? '(unknown path)';
    const error = err instanceof Error ? err : new Error(String(err));
    reportError(error, { method: 'handler', path }, ctx.logger);
  };

  const mergedHooks: GlobalHooks = {
    onRequest: globalHooks?.onRequest ?? [],
    // Append dev hook after user hooks — never clobbers user hooks.
    onError: [...(globalHooks?.onError ?? []), devErrorHook],
    onResponse: globalHooks?.onResponse ?? [],
  };

  // Server actions. Loaded and registered on every rebuild, so editing an
  // action file takes effect after a successful rebuild. Registration is
  // deferred to the commit point; failed candidates never change dispatch.
  // This server's allowlist also makes deleted exports unreachable without
  // clearing the process-global action registry owned by other runtimes.
  const actionModules: Record<string, Record<string, unknown>> = {};
  const actionIds = new Set<string>();
  for (const mod of forManifest.actions ?? []) {
    const loaded = await ctx.loadModule(mod.filePath, cache);
    actionModules[mod.moduleId] = loaded;
    for (const [name, value] of Object.entries(loaded)) {
      if (typeof value === 'function') actionIds.add(`${mod.moduleId}#${name}`);
    }
  }
  const hasActions = Object.keys(actionModules).length > 0;

  // Compile route regexes for the path-existence pre-check (method-agnostic).
  const compiledApiRoutes = compileRoutes(routes);

  return {
    app: createApiApp({ routes, globalHooks: mergedHooks, enableActions: hasActions, formActions: actionModules, bodyLimit: ctx.bodyLimit }),
    compiledApiRoutes,
    internalPaths: hasActions ? [ACTION_ENDPOINT] : [],
    actionModules,
    actionIds,
  };
}
