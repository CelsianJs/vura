/**
 * `vura dev` — Start the local development server.
 *
 * Uses Vite under the hood with @celsian/vura-vite-plugin for:
 * - API route hot-reloading (CelsianJS-compatible req/reply)
 * - Server-mode page rendering (SSR with getServerData)
 * - Task management endpoints (/__tasks/*)
 * - File-based routing with automatic route scanning
 * - TypeScript compilation via Vite's esbuild transform
 *
 * Usage:
 *   vura dev              — Start dev server on port 3000
 *   vura dev --port 8080  — Start on custom port
 */

import { renderToString as builtinRenderToString } from 'what-framework/server';
import type { PluginOption } from 'vite';
import { importBundle } from './shared.js';
import { loadConfig } from '../config-loader.js';
import { createDevBundler, type DevBuildOptions, type DevBundle } from './dev-bundles.js';
import { changedFiles, createStandaloneReload, emptiedFiles, sourceSnapshot, watchStandaloneSource } from './standalone-reload.js';
import {
  buildManifest,
  compilePageRoutes,
  matchPageRoute,
  compileRoutes,
  matchApiPath,
  getLogger,
  wrapDocument,
  clientLayoutPayload,
  layoutExportsLoader,
  escapeHtml,
  parseNodeBody,
  reportError,
  getMimeType,
  runTaskOnce,
  buildTaskEnvelope,
  createApiApp,
  createWsUpgradeHandler,
  createNoServerWebSocketServer,
  GLOBAL_HOOKS_FILENAMES,
  nodeToWebRequest,
  writeWebResponse,
  registerActionModules,
  ACTION_ENDPOINT,
  createMiddlewareRunner,
  createVuraRenderRoute,
  createVuraStreamRoute,
  isStreamingPage,
} from '@celsian/vura-core';
import type {
  PageRoute,
  CompiledPageRoute,
  RuntimeApiRoute,
  GlobalHooks,
  RouteManifest,
  LocalChildDispatch,
  StepRecord,
  MiddlewareModule,
  RuntimePage,
} from '@celsian/vura-core';

/** `@celsian/vura-vite-plugin`, loaded only when Vite is installed. */
const VITE_PLUGIN_PACKAGE = '@celsian/vura-vite-plugin';
type VitePluginFactory = (options: Record<string, unknown>) => PluginOption;

interface DevOptions {
  port: number;
  host: string;
  projectRoot: string;
  /** vura.config `api.bodyLimit`. */
  bodyLimit?: number;
}

export function parseDevOptions(args: string[], projectRoot: string = process.cwd()): DevOptions {
  const portArg = args.find((_, i) => args[i - 1] === '--port');
  const hostArg = args.find((_, i) => args[i - 1] === '--host');
  return {
    port: portArg ? parseInt(portArg, 10) : 3000,
    host: hostArg || '127.0.0.1',
    projectRoot,
  };
}

export function isLanDevHost(host: string): boolean {
  return host === '0.0.0.0' || host === '::' || (!['127.0.0.1', 'localhost', '::1'].includes(host));
}

type TaskAdminHeaders = {
  authorization?: string | string[];
};

function normalizeSocketRemoteAddress(remoteAddress: string | undefined): string {
  const addr = remoteAddress || '';
  return addr.startsWith('::ffff:') ? addr.slice(7) : addr;
}

export function isTaskAdminRequestAuthorized(
  headers: TaskAdminHeaders,
  remoteAddress: string | undefined,
  env: { THEN_TASK_SECRET?: string; NODE_ENV?: string } = process.env,
): boolean {
  const taskSecret = (env.THEN_TASK_SECRET || '').trim();
  const authHeader = headers.authorization;
  const authorization = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (taskSecret && authorization === `Bearer ${taskSecret}`) return true;

  const nodeEnv = (env.NODE_ENV || '').toLowerCase();
  const isExplicitNonProduction = nodeEnv === 'development' || nodeEnv === 'dev' || nodeEnv === 'test';
  const normalizedRemoteAddr = normalizeSocketRemoteAddress(remoteAddress);
  const isLocal = normalizedRemoteAddr === '127.0.0.1' || normalizedRemoteAddr === '::1';
  return !taskSecret && isExplicitNonProduction && isLocal;
}

/**
 * Load .env files into process.env without overriding existing values.
 * Priority order: .env.local > .env.{NODE_ENV} > .env
 * (earlier files take precedence — later files don't override)
 */
async function loadEnvFiles(projectRoot: string): Promise<void> {
  const { readFile: rf } = await import('node:fs/promises');
  const { join: pjoin } = await import('node:path');

  const nodeEnv = process.env.NODE_ENV || 'development';
  const envFiles = ['.env.local', `.env.${nodeEnv}`, '.env'];

  for (const envFile of envFiles) {
    try {
      const content = await rf(pjoin(projectRoot, envFile), 'utf-8');
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIndex = trimmed.indexOf('=');
        if (eqIndex === -1) continue;
        const key = trimmed.slice(0, eqIndex).trim();
        let value = trimmed.slice(eqIndex + 1).trim();
        // Strip surrounding quotes
        if ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))) {
          value = value.slice(1, -1);
        }
        // Don't override existing env vars (earlier files take precedence)
        if (process.env[key] === undefined) {
          process.env[key] = value;
        }
      }
    } catch {
      // File doesn't exist — skip silently
    }
  }
}

export async function devCommand(args: string[]): Promise<void> {
  const opts = parseDevOptions(args);

  console.log('\n  vura dev\n');

  // Load .env files (.env.local > .env.{NODE_ENV} > .env)
  await loadEnvFiles(opts.projectRoot);

  opts.bodyLimit = (await loadConfig(opts.projectRoot)).api?.bodyLimit;

  // Scan routes for initial info
  const manifest = await buildManifest(opts.projectRoot);
  console.log(`  Found ${manifest.api.length} API routes, ${manifest.pages.length} pages`);

  // Try to use Vite with our plugin
  try {
    const vite = await import('vite');
    // An optional peer the CLI does not depend on, so the specifier is a
    // variable and the module's shape is stated here.
    const pluginMod = (await import(VITE_PLUGIN_PACKAGE)) as { thenPlugin?: VitePluginFactory; default?: VitePluginFactory };
    const thenPlugin = pluginMod.thenPlugin ?? pluginMod.default;
    if (!thenPlugin) throw new Error(`${VITE_PLUGIN_PACKAGE} has no thenPlugin export`);

    const server = await vite.createServer({
      root: opts.projectRoot,
      server: {
        port: opts.port,
        host: opts.host,
      },
      plugins: [
        thenPlugin({ root: opts.projectRoot, bodyLimit: opts.bodyLimit }),
      ],
    });

    await server.listen();
    server.printUrls();
    if (isLanDevHost(opts.host)) {
      console.warn(`  [vura] Dev server exposed on ${opts.host}. Only use --host for trusted LAN testing.`);
    }
    console.log();

    // Print route table
    printRouteTable(manifest);
  } catch (err) {
    // Vite not available — fall back to standalone Node server
    const { code, message } = err as NodeJS.ErrnoException;
    if (code === 'ERR_MODULE_NOT_FOUND' || message?.includes('Cannot find')) {
      console.log('  Vite not found, starting standalone dev server...\n');
      await startStandaloneServer(manifest, opts);
      // Keep the dev process alive until the user interrupts it.
      await new Promise(() => {});
    } else {
      throw err;
    }
  }
}

function printRouteTable(manifest: Awaited<ReturnType<typeof buildManifest>>): void {
  console.log('  API Routes:');
  for (const route of manifest.api) {
    const methods = route.methods.join(', ');
    const icon = route.kind === 'serverless' ? 'λ' : route.kind === 'hot' ? '●' : '⏳';
    console.log(`    ${icon} ${methods.padEnd(18)} ${route.urlPattern}`);
  }
  if (manifest.pages.length > 0) {
    console.log('  Pages:');
    for (const page of manifest.pages) {
      const icon = page.mode === 'static' ? '◆' : page.mode === 'server' ? '◈' : page.mode === 'client' ? '◇' : '⬡';
      console.log(`    ${icon} ${page.mode.padEnd(18)} ${page.urlPattern}`);
    }
  }
  const actions = manifest.actions ?? [];
  if (actions.length > 0) {
    console.log('  Actions:');
    for (const mod of actions) {
      for (const name of mod.exports) {
        console.log(`    ⚡ ${'server action'.padEnd(18)} ${mod.moduleId}#${name}`);
      }
    }
  }
  console.log();
}

/**
 * Standalone dev server without Vite, including page hydration and full reload.
 * Uses Node's built-in HTTP server with file watching.
 *
 * Exported for tests. Resolves once the server is listening and returns a
 * handle; devCommand keeps the process alive itself.
 */
export async function startStandaloneServer(
  manifest: Awaited<ReturnType<typeof buildManifest>>,
  opts: DevOptions,
): Promise<{ server: import('node:http').Server; port: number; close: () => Promise<void> }> {
  const { createServer } = await import('node:http');
  const { join } = await import('node:path');

  const bundler = createDevBundler(opts.projectRoot);

  // One module instance per route file, shared by the HTTP app AND every ws
  // connection. Module-level state (rooms Maps, Sets, counters — the hot-route
  // wedge) must survive across connections/requests, matching prod (one
  // bundled instance) and Vite dev (ssrLoadModule's cache). importBundle
  // imports a unique URL per call, so without this cache every connection got
  // a fresh instance. An fs-watcher rescan replaces the modules a save touched:
  // edits still apply on the next connection/request — the documented dev
  // contract.
  interface ModuleCache {
    modules: Map<string, Promise<Record<string, unknown>>>;
    /** The source files each loaded bundle was built from. */
    inputs: Map<string, ReadonlySet<string>>;
  }
  const newModuleCache = (): ModuleCache => ({ modules: new Map(), inputs: new Map() });
  let moduleCache = newModuleCache();
  function cacheImport(filePath: string, cache: ModuleCache, bundle: Promise<DevBundle>): Promise<Record<string, unknown>> {
    const mod = bundle.then(async ({ text, inputs }) => {
      const loaded = await importBundle(opts.projectRoot, filePath, text);
      cache.inputs.set(filePath, inputs);
      return loaded;
    });
    // Never cache failures (e.g. a syntax error mid-edit): the next
    // connection retries the load instead of replaying the rejection.
    mod.catch(() => {
      if (cache.modules.get(filePath) === mod) cache.modules.delete(filePath);
    });
    cache.modules.set(filePath, mod);
    return mod;
  }
  function loadHandlerCached(filePath: string, cache: ModuleCache = moduleCache): Promise<Record<string, unknown>> {
    return cache.modules.get(filePath)
      ?? cacheImport(filePath, cache, bundler.server([filePath]).then((built) => built.get(filePath)!));
  }
  /**
   * Bundle every module not yet in `cache` in one batch, then import them in
   * the order given, so module side effects run in the order they always did.
   */
  async function preloadModules(filePaths: readonly string[], cache: ModuleCache, build: DevBuildOptions = {}): Promise<void> {
    const missing = [...new Set(filePaths)].filter((filePath) => !cache.modules.has(filePath));
    if (missing.length === 0) return;
    const built = await bundler.server(missing, build);
    for (const filePath of missing) {
      await (cache.modules.get(filePath) ?? cacheImport(filePath, cache, Promise.resolve(built.get(filePath)!)));
    }
  }

  const logger = getLogger();
  let committedSource = await sourceSnapshot(opts.projectRoot, GLOBAL_HOOKS_FILENAMES);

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

  const devErrorDocument = (html: string, reloadScript: string): string =>
    wrapDocument(html, { title: 'Vura — Development Error', meta: [], styles: [], scripts: [reloadScript], head: '' });

  // Loader control-flow responses bypass the renderer's extraScripts option.
  // Keep their original document/status while enabling recovery after a save.
  function withReloadClient(html: string, reloadScript: string): string {
    if (html.includes(reloadScript)) return html;
    const script = `<script type="module" src="${reloadScript}"></script>`;
    return html.includes('</body>') ? html.replace('</body>', `${script}</body>`) : html + script;
  }

  const { existsSync } = await import('node:fs');

  // ── Middleware ──
  // Loaded through the same cached loader as routes so an edit is picked up on
  // the next request, and so module-level state in a middleware behaves the way
  // it does in a route. `manifest.middleware` is refreshed by the fs-watcher
  // rescan, so adding or deleting the file mid-session is picked up too.
  async function currentMiddlewareRunner(forManifest: RouteManifest, cache: ModuleCache) {
    if (!forManifest.middleware) return createMiddlewareRunner(null);
    try {
      const mod = await loadHandlerCached(forManifest.middleware, cache);
      return createMiddlewareRunner(mod as MiddlewareModule);
    } catch (err) {
      // A syntax error in middleware must not take the whole dev server down,
      // and it must not silently disable the auth guard the developer is
      // relying on either. Say so, loudly, on every request until it is fixed.
      const error = err instanceof Error ? err : new Error(String(err));
      logger.error(`[vura] middleware failed to load: ${error.message}`);
      throw error;
    }
  }

  function findGlobalHooksFile(): string | null {
    for (const filename of GLOBAL_HOOKS_FILENAMES) {
      if (existsSync(join(opts.projectRoot, filename))) return filename;
    }
    return null;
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
  async function buildStandaloneApiApp(forManifest: RouteManifest, cache: ModuleCache): Promise<{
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
    const hooksFile = findGlobalHooksFile();
    await preloadModules([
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
      const mod = await loadHandlerCached(route.filePath, cache);
      if (route.kind === 'task') continue;
      routes.push({ ...route, module: mod });
    }

    let globalHooks: GlobalHooks | undefined;
    if (hooksFile) {
      const hooksMod = await loadHandlerCached(hooksFile, cache);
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
      reportError(error, { method: 'handler', path }, logger);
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
      const loaded = await loadHandlerCached(mod.filePath, cache);
      actionModules[mod.moduleId] = loaded;
      for (const [name, value] of Object.entries(loaded)) {
        if (typeof value === 'function') actionIds.add(`${mod.moduleId}#${name}`);
      }
    }
    const hasActions = Object.keys(actionModules).length > 0;

    // Compile route regexes for the path-existence pre-check (method-agnostic).
    const compiledApiRoutes = compileRoutes(routes);

    return {
      app: createApiApp({ routes, globalHooks: mergedHooks, enableActions: hasActions, bodyLimit: opts.bodyLimit }),
      compiledApiRoutes,
      internalPaths: hasActions ? [ACTION_ENDPOINT] : [],
      actionModules,
      actionIds,
    };
  }

  // Build initial CelsianApp and page route table
  let { app: apiApp, compiledApiRoutes, internalPaths, actionModules, actionIds } = await buildStandaloneApiApp(manifest, moduleCache);
  registerActionModules(actionModules);
  const reload = createStandaloneReload();
  // In dev mode, compile ALL page routes — not just server/hybrid.
  // Static and server pages are SSR'd on the fly; client pages are served as
  // a shell + on-demand browser bundle (SSR'ing them would run hooks like
  // useSignal outside a component context and throw).
  let compiledPages: CompiledPageRoute[] = compilePageRoutes(manifest.pages);

  // ── Browser page bundles (client/hybrid) — on-demand esbuild, dev cache ──
  const browserScriptPath = (page: PageRoute): string =>
    '/_then/pages/' + page.filePath.replace(/^src\/pages\//, '').replace(/\.(tsx|jsx|ts|js)$/, '.js');

  interface BrowserBundles {
    text: Map<string, string>;
    /** The source files each bundle was built from. */
    inputs: Map<string, ReadonlySet<string>>;
  }
  const newBrowserBundles = (): BrowserBundles => ({ text: new Map(), inputs: new Map() });
  let browserBundleCache = newBrowserBundles();

  async function bundleBrowserPages(pages: readonly PageRoute[], cache: BrowserBundles, build: DevBuildOptions = {}): Promise<void> {
    const built = await bundler.browser(pages.filter((page) => !cache.text.has(page.filePath)), build);
    for (const [filePath, bundle] of built) {
      cache.text.set(filePath, bundle.text);
      cache.inputs.set(filePath, bundle.inputs);
    }
  }

  async function bundleBrowserPage(page: PageRoute, cache = browserBundleCache): Promise<string> {
    await bundleBrowserPages([page], cache);
    return cache.text.get(page.filePath)!;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    if (reload.handle(req, res, url)) return;
    // A request stays on one committed generation, even across async renders.
    const requestManifest = manifest;
    const requestApiApp = apiApp;
    const requestApiRoutes = compiledApiRoutes;
    const requestPages = compiledPages;
    const requestModules = moduleCache;
    const requestBundles = browserBundleCache;
    const requestInternalPaths = internalPaths;
    const requestActionIds = actionIds;
    const reloadScript = reload.scriptPath();
    const method = (req.method ?? 'GET').toUpperCase();
    const reqCtx = logger.requestStart(method, url.pathname);
    const log = logger.child(reqCtx.requestId);

    // Track response to log at end
    res.on("finish", () => {
      logger.requestEnd(reqCtx, res.statusCode);
    });

    // CORS headers are opt-in for dev mode; no wildcard CORS by default.
    const corsOrigin = process.env.THEN_CORS_ORIGIN;
    if (corsOrigin) {
      res.setHeader('Access-Control-Allow-Origin', corsOrigin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
      res.setHeader('Access-Control-Max-Age', '86400');
    }

    // Handle CORS preflight
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // ── Middleware ──
    // Before static serving, before routes: an auth guard has to be able to
    // keep a visitor away from a page, and a page may be a prerendered file.
    let middlewareHeaders: Headers | undefined;
    {
      try {
        const runner = await currentMiddlewareRunner(requestManifest, requestModules);
        if (runner.enabled) {
          const webReq = new Request(url.toString(), {
            method,
            headers: req.headers as Record<string, string>,
          });
          const outcome = await runner.run(webReq, url);
          if (outcome.response) {
            const headers: Record<string, string> = {};
            outcome.response.headers.forEach((v, k) => { headers[k] = v; });
            res.writeHead(outcome.response.status, headers);
            res.end(outcome.response.body ? await outcome.response.text() : '');
            return;
          }
          middlewareHeaders = outcome.headers;
        }
        if (middlewareHeaders) {
          for (const [k, v] of middlewareHeaders) {
            if (!res.hasHeader(k)) res.setHeader(k, v);
          }
        }
      } catch (err) {
        logger.error(`[vura] middleware request failed: ${err instanceof Error ? err.message : String(err)}`);
        const html = req.headers.accept?.includes('text/html');
        res.writeHead(500, { 'Content-Type': html ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' });
        const message = 'Middleware failed. See the dev server log.';
        res.end(html ? devErrorDocument(`<h1>500 — Server Error</h1><p>${message}</p>`, reloadScript) : message);
        return;
      }
    }

    // Static file serving from public/ directory
    if (method === 'GET' || method === 'HEAD') {
      const publicDir = join(opts.projectRoot, 'public');
      const safePath = url.pathname.replace(/\.\./g, ''); // basic traversal guard
      const staticPath = join(publicDir, safePath);
      // Only serve if path is within publicDir (prevent traversal)
      const { normalize: normPath, resolve: resolvePath } = await import('node:path');
      const normalizedStatic = normPath(resolvePath(staticPath));
      const normalizedPublic = normPath(resolvePath(publicDir));
      if (normalizedStatic.startsWith(normalizedPublic + '/') || normalizedStatic === normalizedPublic) {
        try {
          const { stat: statAsync } = await import('node:fs/promises');
          const fileStat = await statAsync(normalizedStatic);
          if (fileStat.isFile()) {
            const { createReadStream } = await import('node:fs');
            const contentType = getMimeType(normalizedStatic);
            res.writeHead(200, {
              'Content-Type': contentType,
              'Content-Length': fileStat.size.toString(),
              'Cache-Control': 'no-cache',
            });
            if (method === 'HEAD') { res.end(); return; }
            const stream = createReadStream(normalizedStatic);
            stream.pipe(res);
            stream.on('error', () => { if (!res.writableEnded) res.end(); });
            return;
          }
        } catch {
          // File doesn't exist — fall through to route matching
        }
      }
    }

    // Health check
    if (url.pathname === '/__health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, framework: 'Vura', mode: 'dev' }));
      return;
    }

    // Task management endpoints
    if (url.pathname.startsWith('/__tasks')) {
      if (!isTaskAdminRequestAuthorized(req.headers, req.socket?.remoteAddress)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Forbidden' }));
        return;
      }
    }

    if (url.pathname === '/__tasks' && method === 'GET') {
      const taskRoutes = requestManifest.api.filter(r => r.kind === 'task');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        tasks: taskRoutes.map(r => ({ name: r.urlPattern, config: r.config })),
      }));
      return;
    }

    if (url.pathname.startsWith('/__tasks/') && method === 'POST') {
      const taskName = url.pathname.slice('/__tasks/'.length);
      const taskRoutes = requestManifest.api.filter(r => r.kind === 'task');
      const taskRoute = taskRoutes.find(r =>
        r.urlPattern.replace(/^\/api\//, '').replace(/\//g, '.') === taskName
      );
      if (!taskRoute) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Task not found: ' + taskName }));
        return;
      }
      try {
        const mod = await loadHandlerCached(taskRoute.filePath, requestModules);
        if (typeof mod.POST !== 'function') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Task must export POST handler' }));
          return;
        }
        const body = await parseNodeBody(req);
        // Accept both `{ input: ... }` (legacy admin convention + the platform's
        // `{ taskId, input, attempt, runId?, steps? }` wrapper) and a raw payload
        // posted directly as the body (enqueue()'s local fallback).
        const isWrapper = body && typeof body === 'object' && 'input' in body;
        const input = isWrapper ? (body as { input?: unknown }).input : body;
        // Platform cron/synthetic dispatches (X-Vura-Cron: true) skip input
        // validation, mirroring the standalone server + in-process cron.
        const isCronDispatch = String(req.headers['x-vura-cron'] ?? '').toLowerCase() === 'true';
        const isPlatformDispatch = String(req.headers['x-vura-task-id'] ?? '') !== '';
        // Dispatch body v2 (Phase 2): tolerate-absent runId + steps.
        const runId = isWrapper && typeof (body as { runId?: unknown }).runId === 'string'
          ? (body as { runId?: string }).runId
          : undefined;
        const dispatchSteps: Record<string, StepRecord> =
          isWrapper && (body as { steps?: unknown }).steps && typeof (body as { steps?: unknown }).steps === 'object'
            ? ((body as { steps?: Record<string, StepRecord> }).steps as Record<string, StepRecord>)
            : {};

        // Off-platform child dispatcher so `step.waitForTask` resolves the child
        // in-process during `vura dev` (no durable platform → waits run locally).
        const localChildDispatch: LocalChildDispatch = async (childName, childPayload) => {
          const childRoute = requestManifest.api.find(
            (r) => r.kind === 'task' &&
              r.urlPattern.replace(/^\/api\//, '').replace(/\//g, '.') === childName,
          );
          if (!childRoute) return { ok: false, error: `Task not found: ${childName}` };
          const childMod = await loadHandlerCached(childRoute.filePath, requestModules);
          if (typeof childMod.POST !== 'function') return { ok: false, error: 'Task must export POST handler' };
          const childRes = await runTaskOnce({
            name: childName,
            config: {
              retries: typeof childRoute.config.retries === 'number' ? childRoute.config.retries : 0,
              timeout: typeof childRoute.config.timeout === 'number' ? childRoute.config.timeout : 30_000,
            },
            handler: childMod.POST as (ctx: { attempt: number; input: unknown }) => unknown,
          }, { input: childPayload, hasPlatform: false, localChildDispatch });
          return childRes.status === 'completed'
            ? { ok: true, result: childRes.result }
            : { ok: false, error: childRes.error };
        };

        const runResult = await runTaskOnce({
          name: taskName,
          config: {
            retries: typeof taskRoute.config.retries === 'number' ? taskRoute.config.retries : 0,
            timeout: typeof taskRoute.config.timeout === 'number' ? taskRoute.config.timeout : 30_000,
          },
          handler: mod.POST as (ctx: { attempt: number; input: unknown }) => unknown,
          inputSchema: isCronDispatch ? undefined : mod.input,
        }, {
          input,
          runId,
          steps: dispatchSteps,
          hasPlatform: isPlatformDispatch ? true : undefined,
          localChildDispatch,
        });

        if (runResult.validationError) {
          res.writeHead(runResult.validationError.statusCode, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(runResult.validationError.body));
          return;
        }

        // Additive envelope + legacy status/result for backward compatibility.
        const envelope = buildTaskEnvelope(taskName, runResult);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...envelope, status: runResult.status, ...(runResult.error !== undefined ? { error: runResult.error } : {}) }));
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        reportError(error, { method, path: url.pathname, requestId: reqCtx.requestId }, logger);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: error.message }));
      }
      return;
    }

    // Route info
    if (url.pathname === '/' && requestManifest.pages.length === 0 && !req.headers.accept?.includes('text/html')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        framework: 'Vura',
        mode: 'dev',
        routes: requestManifest.api.map(r => r.methods.map(m => `${m} ${r.urlPattern}`)).flat(),
      }));
      return;
    }

    // Try API route matching via CelsianApp.handle (A1.3 dev/prod parity)
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/__vura/')) {
      // Route-existence pre-check (method-agnostic): if no manifest API route
      // pattern matches this pathname, skip celsian entirely and fall through to
      // pages/404. This also correctly passes through intentional handler 404s —
      // if the route exists but returns 404, that response is delivered as-is.
      if (matchApiPath(requestApiRoutes, url.pathname) || requestInternalPaths.includes(url.pathname)) {
        try {
          if (url.pathname === ACTION_ENDPOINT && method === 'POST') {
            const id = req.headers['x-vura-action'];
            if (typeof id === 'string' && !requestActionIds.has(id)) {
              res.writeHead(404, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'Action not found' }));
              return;
            }
          }
          const webReq = nodeToWebRequest(req, url);
          const webRes = await requestApiApp.handle(webReq);
          // A matched route's response is always delivered — including intentional
          // 404s from the handler. The pre-check above guarantees the route exists.
          await writeWebResponse(res, webRes);
          return;
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          reportError(error, { method, path: url.pathname, requestId: reqCtx.requestId }, logger);
          if (!res.writableEnded) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: error.message }));
          }
          return;
        }
      }
      // No manifest route matched — fall through to pages/404.
    }

    // Serve on-demand browser bundles for client/hybrid pages (mirrors the
    // production /_then/pages/*.js layout emitted by `vura build`).
    if (method === 'GET' && url.pathname.startsWith('/_then/pages/') && url.pathname.endsWith('.js')) {
      const target = requestManifest.pages.find(
        p => (p.mode === 'client' || p.mode === 'hybrid') && browserScriptPath(p) === url.pathname,
      );
      if (target) {
        try {
          const code = await bundleBrowserPage(target, requestBundles);
          res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(code);
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          reportError(error, { method: 'GET', path: url.pathname, requestId: reqCtx.requestId }, logger);
          if (!res.writableEnded) {
            res.writeHead(500, { 'Content-Type': 'text/javascript' });
            res.end(`console.error(${JSON.stringify('[vura] client bundle failed: ' + error.message)});`);
          }
        }
        return;
      }
    }

    // Try server-mode page matching (uses shared compilePageRoutes/matchPageRoute)
    if (method === 'GET' || method === 'HEAD') {
      const pageMatch = matchPageRoute(requestPages, url.pathname);
      if (pageMatch) {
        try {
          const mod = await loadHandlerCached(pageMatch.page.filePath, requestModules);
          const Component = mod.default;
          const pageConfig = (mod.page ?? {}) as Partial<Parameters<typeof wrapDocument>[1]>;

          // Client pages render entirely in the browser: serve the shell +
          // bundle. SSR'ing them here would call hooks (useSignal, useState)
          // outside a component context and 500.
          // Its layouts' loaders run as `vura build` runs them, with no
          // request, so a layout reads the same data here as in production.
          if (pageMatch.page.mode === 'client') {
            const layoutModules = await Promise.all(
              (pageMatch.page.layouts ?? []).map((layoutPath) =>
                layoutExportsLoader(opts.projectRoot, layoutPath) ? loadHandlerCached(layoutPath, requestModules) : undefined,
              ),
            );
            const html = wrapDocument('<div id="loading">Loading...</div>', {
              title: pageConfig.title ?? 'Vura App',
              meta: pageConfig.meta ?? [],
              styles: pageConfig.styles ?? [],
              scripts: [...(pageConfig.scripts ?? []), browserScriptPath(pageMatch.page), reloadScript],
              head: pageConfig.head ?? '',
              bodyEnd: await clientLayoutPayload(pageMatch.page, layoutModules),
            });
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store' });
            res.end(method === 'HEAD' ? '' : html);
            return;
          }

          if (typeof Component === 'function') {
            // Rendered by the SAME function the production server uses.
            // The dev server used to carry its own copy of this logic, and it
            // drifted: it called the component directly instead of through
            // `h()`, it knew only `getServerData` and not `loader`, and it had
            // no layout data, no payload and no notFound/redirect. So RFC 0001
            // loaders worked in a built app and failed in `vura dev`, which is
            // where a developer meets the feature first.
            const layoutModules: Record<string, unknown>[] = [];
            for (const layoutPath of pageMatch.page.layouts ?? []) {
              layoutModules.push(await loadHandlerCached(layoutPath, requestModules));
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
              let streamed = await devStreamRouteFor(pageMatch.page, reloadScript)({
                path: url.pathname,
                query: Object.fromEntries(url.searchParams.entries()),
                route: { path: url.pathname, page: { mode: 'server' as const }, vura: runtimePage },
                params: pageMatch.params,
                request: webReq,
              });
              streamed.headers.set('Cache-Control', 'private, no-store');
              if (method !== 'HEAD' && streamed.status >= 400 && streamed.body && streamed.headers.get('content-type')?.includes('text/html')) {
                const html = withReloadClient(await streamed.text(), reloadScript);
                streamed.headers.delete('content-length');
                streamed = new Response(html, { status: streamed.status, statusText: streamed.statusText, headers: streamed.headers });
              }
              await writeWebResponse(res, streamed);
              return;
            }

            const result = await devRenderRouteFor(pageMatch.page, reloadScript)({
              path: url.pathname,
              query: Object.fromEntries(url.searchParams.entries()),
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
            res.end(method === 'HEAD' ? '' : result.status >= 400 ? withReloadClient(result.html, reloadScript) : result.html);
            return;
          }
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          reportError(error, { method: 'GET', path: url.pathname, requestId: reqCtx.requestId }, logger);
          log.error(`page render error ${url.pathname}`, { error: error.message });
          if (!res.writableEnded) {
            res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store' });
            res.end(method === 'HEAD' ? '' : devErrorDocument(`<h1>500 — Server Error</h1><pre>${escapeHtml(error.message)}</pre>`, reloadScript));
          }
          return;
        }
      }
    }

    // 404
    if ((method === 'GET' || method === 'HEAD') && req.headers.accept?.includes('text/html')) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store' });
      res.end(method === 'HEAD' ? '' : devErrorDocument('<h1>404 — Not Found</h1>', reloadScript));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found', path: url.pathname }));
  });
  // closeAllConnections() excludes upgraded sockets. Track them too so the
  // exported lifecycle handle also closes hot-route WS clients reliably.
  const sockets = new Set<import('node:net').Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  // ─── WebSocket upgrades for hot routes ───
  // Wired BEFORE listen — upgrade can fire with the first connection. Vura
  // owns this whole server, so unmatched upgrade paths are 404-rejected.
  let wsMod: unknown;
  try {
    wsMod = await import('ws');
  } catch {
    // 'ws' is optional — warn only when websocket hot routes would silently
    // not work without it.
    if (manifest.api.some((r) => r.kind === 'hot' && r.hasWebsocket)) {
      console.warn(
        '  [vura] Hot routes export websocket() but the "ws" package is not installed. ' +
        'Install it with: npm install ws. WebSocket upgrades are disabled in dev.',
      );
    }
  }
  // Open ws connection count — used by the rescan notice below.
  let openWsConnections = 0;
  if (wsMod !== undefined) {
    const wss = createNoServerWebSocketServer(wsMod);
    server.on('upgrade', createWsUpgradeHandler({
      wss,
      // `manifest` is reassigned by the fs-watcher rescan below — recompiling
      // per upgrade keeps new/renamed hot routes connectable without restart.
      getWsRoutes: () =>
        compileRoutes(manifest.api.filter((r) => r.kind === 'hot' && r.hasWebsocket)),
      // Cached per file (same instance the HTTP app uses) — the rescan clears
      // the cache, so edits still apply on the next connection.
      loadModule: (route) => loadHandlerCached(route.filePath),
      // apiApp is rebuilt on rescan — always use the latest app's registry.
      getWsRegistry: () => apiApp.wsRegistry,
      onUnmatched: 'reject',
      onOpen: () => { openWsConnections++; },
      onClose: () => { openWsConnections--; },
    }));
  }

  // Coalesce saves and serialize rebuilds. Candidate caches stay private:
  // HTTP/WS requests during a broken edit retain the old module identities.
  let closed = false;
  let rescanRequested = false;
  let rescanTimer: ReturnType<typeof setTimeout> | undefined;
  let rescanPromise: Promise<void> | undefined;
  let sourceEvent: (() => void) | undefined;
  async function rescanSource(): Promise<void> {
    rescanRequested = false;
    try {
      let source = await sourceSnapshot(opts.projectRoot, GLOBAL_HOOKS_FILENAMES);
      if (source.fingerprint === committedSource.fingerprint || closed) return;
      const emptied = emptiedFiles(committedSource, source);
      if (emptied.length > 0) {
        // A save that truncates and then writes reports the empty file first.
        // Empty middleware means none, so wait for the next event (or 200 ms,
        // for a file really emptied) instead of publishing a generation from it.
        console.log(`  [vura] ${emptied.join(', ')} is empty, waiting for the save to finish`);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => sourceEvent?.(), 200);
          sourceEvent = () => { clearTimeout(timer); sourceEvent = undefined; resolve(); };
        });
        if (closed) return;
        rescanRequested = false;
        source = await sourceSnapshot(opts.projectRoot, GLOBAL_HOOKS_FILENAMES);
        if (source.fingerprint === committedSource.fingerprint) return;
      }
      const nextManifest = await buildManifest(opts.projectRoot);
      const nextPages = compilePageRoutes(nextManifest.pages);
      const nextModules = newModuleCache();
      const nextBundles = newBrowserBundles();
      // Validate every rebuilt server entry and browser bundle before telling a
      // page to reload. A failed page/middleware/task import is a failed
      // generation, not a success event followed by an unusable browser refresh.
      const hooksFile = findGlobalHooksFile();
      const serverEntries = [
        ...nextManifest.api.map((route) => route.filePath),
        ...(hooksFile ? [hooksFile] : []),
        ...(nextManifest.actions ?? []).map((mod) => mod.filePath),
        ...(nextManifest.middleware ? [nextManifest.middleware] : []),
        ...nextManifest.pages.flatMap((page) => [page.filePath, ...(page.layouts ?? [])]),
      ];
      const browserPages = nextManifest.pages.filter((page) => page.mode === 'hybrid' || page.mode === 'client');
      if (sameRoutes(manifest, nextManifest)) {
        // Same routes: rebuild only the bundles built from a changed file, and
        // carry every other module instance and bundle into the new generation.
        // A route file that was never loaded is bundled only when it changed,
        // which validates it; otherwise it stays lazy and loads from disk.
        const changed = [...changedFiles(committedSource, source)];
        const touched = (inputs: ReadonlySet<string>) => changed.some((file) => inputs.has(file));
        const rebuildServer: string[] = [];
        for (const filePath of new Set(serverEntries)) {
          const inputs = moduleCache.inputs.get(filePath);
          const mod = moduleCache.modules.get(filePath);
          if (inputs && mod && !touched(inputs)) {
            nextModules.modules.set(filePath, mod);
            nextModules.inputs.set(filePath, inputs);
          } else if (inputs || changed.includes(filePath)) {
            rebuildServer.push(filePath);
          }
        }
        const rebuildBrowser: PageRoute[] = [];
        for (const page of browserPages) {
          const inputs = browserBundleCache.inputs.get(page.filePath);
          const text = browserBundleCache.text.get(page.filePath);
          if (inputs && text !== undefined && !touched(inputs)) {
            nextBundles.text.set(page.filePath, text);
            nextBundles.inputs.set(page.filePath, inputs);
          } else if (inputs || changed.includes(page.filePath)) {
            rebuildBrowser.push(page);
          }
        }
        if (rebuildServer.length === 0 && rebuildBrowser.length === 0) {
          // Nothing that is loaded or routed was built from these files.
          committedSource = source;
          return;
        }
        await preloadModules(rebuildServer, nextModules, { keep: true });
        await bundleBrowserPages(rebuildBrowser, nextBundles, { keep: true });
      } else {
        // A route was added, removed or reconfigured: rebuild everything.
        await preloadModules(serverEntries, nextModules, { keep: true });
        await bundleBrowserPages(browserPages, nextBundles, { keep: true });
      }
      const next = await buildStandaloneApiApp(nextManifest, nextModules);
      if (nextManifest.middleware && nextModules.modules.has(nextManifest.middleware)) {
        await currentMiddlewareRunner(nextManifest, nextModules);
      }
      if (closed) return;
      // Saves arriving while esbuild ran invalidate the entire candidate.
      if ((await sourceSnapshot(opts.projectRoot, GLOBAL_HOOKS_FILENAMES)).fingerprint !== source.fingerprint) {
        rescanRequested = true;
        return;
      }
      if (closed) return;
      registerActionModules(next.actionModules);
      apiApp = next.app;
      compiledApiRoutes = next.compiledApiRoutes;
      internalPaths = next.internalPaths;
      actionIds = next.actionIds;
      manifest = nextManifest;
      compiledPages = nextPages;
      moduleCache = nextModules;
      browserBundleCache = nextBundles;
      committedSource = source;
      reload.publish();
      console.log('  [vura] source updated — reloading browser pages');
      if (openWsConnections > 0) {
        console.log('  [vura] routes re-scanned — open WebSocket clients keep their old room registry; reconnect to rejoin');
      }
    } catch (err) {
      console.error(`  [vura] route re-scan failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  function scheduleRescan(): void {
    if (closed) return;
    sourceEvent?.();
    rescanRequested = true;
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => {
      rescanTimer = undefined;
      if (rescanPromise) return;
      rescanPromise = rescanSource().finally(() => {
        rescanPromise = undefined;
        if (rescanRequested && !closed) scheduleRescan();
      });
    }, 60);
    rescanTimer.unref();
  }
  const stopWatching = watchStandaloneSource(opts.projectRoot, GLOBAL_HOOKS_FILENAMES, scheduleRescan);
  // Catch a save made between the initial source snapshot and watcher setup.
  scheduleRescan();
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    return closing ??= (async () => {
      closed = true;
      process.off('SIGINT', onSigint);
      clearTimeout(rescanTimer);
      sourceEvent?.();
      stopWatching();
      reload.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rescanPromise;
      await bundler.dispose();
    })();
  }
  const onSigint = (): void => { void close().then(() => process.exit(0)); };
  process.on('SIGINT', onSigint);

  await new Promise<void>((resolve) => {
    server.listen(opts.port, opts.host, () => {
      // The *bound* port, not the requested one. `--port 0` means "pick a free
      // port", and printing the request back gave a URL of `:0`, which cannot
      // be connected to. The address is also what tells you which port you got
      // when the requested one was taken.
      const addr = server.address();
      const boundPort = addr && typeof addr === 'object' ? addr.port : opts.port;
      console.log(`  Server listening on http://${opts.host}:${boundPort}\n`);
      // Warn once at startup when the user explicitly exposes the dev server beyond loopback.
      if (isLanDevHost(opts.host)) {
        console.warn(`  [vura] Dev server exposed on ${opts.host}. Only use --host for trusted LAN testing.`);
      }
      printRouteTable(manifest);
      resolve();
    });
  });

  const address = server.address() as { port: number };
  return {
    server,
    port: address.port,
    close,
  };
}

/** Whether two manifests describe the same routes; `timestamp` changes on every scan. */
function sameRoutes(a: RouteManifest, b: RouteManifest): boolean {
  return JSON.stringify({ ...a, timestamp: undefined }) === JSON.stringify({ ...b, timestamp: undefined });
}

// All rendering, matching, parsing, and escaping utilities are now imported
// from @celsian/vura-core — no local copies needed. See:
//   wrapDocument, escapeHtml — from static-render.ts; renderToString — from what-framework/server
//   compilePageRoutes, matchPageRoute — from match.ts
//   createApiApp, nodeToWebRequest, writeWebResponse — A1.3 celsian API path
