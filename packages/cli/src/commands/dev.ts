/**
 * `vura dev`: start the local development server.
 *
 * With Vite and @celsian/vura-vite-plugin installed, it runs Vite with that
 * plugin. Otherwise it runs the standalone Node server in this file: esbuild
 * bundles each route (dev-bundles.ts), and a file watcher rebuilds what
 * changed and reloads the browser (standalone-reload.ts).
 *
 * Usage:
 *   vura dev              — Start dev server on port 3000
 *   vura dev --port 8080  — Start on custom port
 */

import type { PluginOption } from 'vite';
import { importBundle, loadEnvFiles } from './shared.js';
import { loadConfig } from '../config-loader.js';
import { createDevBundler, type DevBuildOptions, type DevBundle } from './dev-bundles.js';
import { changedFiles, createStandaloneReload, emptiedFiles, sourceSnapshot, watchMissedSaves, watchStandaloneSource } from './standalone-reload.js';
import {
  buildStandaloneApiApp,
  devErrorDocument,
  middlewareRunner,
  serveApi,
  serveBrowserBundle,
  serveMiddleware,
  servePage,
  serveTasks,
  type BrowserBundles,
  type DevApiAppContext,
  type DevContext,
  type DevRequest,
  type ModuleCache,
} from './dev-stages.js';
import {
  buildManifest,
  routingOptions,
  compilePageRoutes,
  compileRoutes,
  getLogger,
  serveStaticIfFound,
  parseIncomingUrl,
  createWsUpgradeHandler,
  createNoServerWebSocketServer,
  GLOBAL_HOOKS_FILENAMES,
  findGlobalHooksFile,
  isTaskAdminRequestAuthorized,
  registerActionModules,
  resolveSecurityHeaders,
  setSecurityHeaders,
} from '@celsian/vura-core';
import type {
  PageRoute,
  CompiledPageRoute,
  RouteManifest,
  SecurityConfig,
  VuraConfig,
} from '@celsian/vura-core';
import { plural } from '../plural.js';

/** `@celsian/vura-vite-plugin`, loaded only when Vite is installed. */
const VITE_PLUGIN_PACKAGE = '@celsian/vura-vite-plugin';
type VitePluginFactory = (options: Record<string, unknown>) => PluginOption;

interface DevOptions {
  port: number;
  host: string;
  projectRoot: string;
  /** vura.config `api.bodyLimit`. */
  bodyLimit?: number;
  /** vura.config `security`. */
  security?: SecurityConfig;
  /** vura.config `static.publicCacheControl`. */
  publicCacheControl?: string;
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

/** The task admin check, from core so every server answers the same way. */
export { isTaskAdminRequestAuthorized };

export async function devCommand(args: string[]): Promise<void> {
  const opts = parseDevOptions(args);

  console.log('\n  vura dev\n');

  // Load .env files (.env.local > .env.{NODE_ENV} > .env)
  await loadEnvFiles(opts.projectRoot);

  const config = await loadConfig(opts.projectRoot);
  opts.projectRoot = config.root;
  opts.bodyLimit = config.api?.bodyLimit;
  opts.security = config.security;
  opts.publicCacheControl = config.static?.publicCacheControl;

  // Scan routes for initial info
  const manifest = await buildManifest(opts.projectRoot, config);
  console.log(`  Found ${plural(manifest.api.length, 'API route')}, ${plural(manifest.pages.length, 'page')}`);

  // Try to use Vite with our plugin
  try {
    const vite = await import('vite');
    // An optional peer the CLI does not depend on, so the specifier is a
    // variable and the module's shape is stated here.
    const pluginMod = (await import(VITE_PLUGIN_PACKAGE)) as { vuraPlugin?: VitePluginFactory; default?: VitePluginFactory };
    const vuraPlugin = pluginMod.vuraPlugin ?? pluginMod.default;
    if (!vuraPlugin) throw new Error(`${VITE_PLUGIN_PACKAGE} has no vuraPlugin export`);

    const server = await vite.createServer({
      root: opts.projectRoot,
      server: {
        port: opts.port,
        host: opts.host,
      },
      plugins: [
        vuraPlugin({ root: config.root, pages: config.pages, api: config.api, bodyLimit: opts.bodyLimit, security: opts.security }),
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
      await startStandaloneServer(manifest, opts, config);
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
  config: Pick<VuraConfig, 'api' | 'pages'> = {},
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
  const { pagesDir, apiDir } = routingOptions(opts.projectRoot, config);
  const sourceRoots = [...new Set(['src', pagesDir.split('/')[0]!, apiDir.split('/')[0]!])];
  let committedSource = await sourceSnapshot(opts.projectRoot, GLOBAL_HOOKS_FILENAMES, sourceRoots);

  const stages: DevContext = {
    projectRoot: opts.projectRoot,
    logger,
    loadModule: loadHandlerCached,
    bundleBrowserPage,
  };
  const apiAppContext: DevApiAppContext = { ...stages, bodyLimit: opts.bodyLimit, preloadModules };

  // Build initial CelsianApp and page route table
  let { app: apiApp, compiledApiRoutes, internalPaths, actionModules, actionIds } = await buildStandaloneApiApp(apiAppContext, manifest, moduleCache);
  registerActionModules(actionModules);
  const reload = createStandaloneReload();
  // In dev mode, compile ALL page routes — not just server/hybrid.
  // Static and server pages are SSR'd on the fly; client pages are served as
  // a shell + on-demand browser bundle (SSR'ing them would run hooks like
  // useSignal outside a component context and throw).
  let compiledPages: CompiledPageRoute[] = compilePageRoutes(manifest.pages);

  // ── Browser page bundles (client/hybrid) — on-demand esbuild, dev cache ──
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

  const securityHeaders = resolveSecurityHeaders(opts.security);
  const server = createServer(async (req, res) => {
    // The same defaults as the production server, so dev and prod agree.
    setSecurityHeaders(res, securityHeaders);
    const url = parseIncomingUrl(req.url, req.headers.host, req.method);
    if (!url) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' });
      res.end(JSON.stringify({ error: 'Bad Request' }));
      return;
    }
    if (reload.handle(req, res, url)) return;
    const method = (req.method ?? 'GET').toUpperCase();
    const reqCtx = logger.requestStart(method, url.pathname);
    // A request stays on one committed generation, even across async renders.
    const scope: DevRequest = {
      req, res, url, method,
      requestId: reqCtx.requestId,
      log: logger.child(reqCtx.requestId),
      reloadScript: reload.scriptPath(),
      manifest,
      modules: moduleCache,
      bundles: browserBundleCache,
      apiApp,
      apiRoutes: compiledApiRoutes,
      internalPaths,
      actionIds,
      pages: compiledPages,
    };

    // Track response to log at end
    res.on("finish", () => {
      logger.requestEnd(reqCtx, res.statusCode);
    });

    // CORS headers are opt-in for dev mode; no wildcard CORS by default. With
    // them on, dev answers every preflight itself. Without them, OPTIONS takes
    // the production server's path, so a route's own OPTIONS export runs.
    const corsOrigin = process.env.VURA_CORS_ORIGIN ?? process.env.THEN_CORS_ORIGIN;
    if (corsOrigin) {
      res.setHeader('Access-Control-Allow-Origin', corsOrigin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
      res.setHeader('Access-Control-Max-Age', '86400');
      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
    }

    if (await serveMiddleware(stages, scope, securityHeaders)) return;

    // public/ files, served by the production server's code: the same
    // symlink guard, Cache-Control (static.publicCacheControl), ETag,
    // Last-Modified and 304. The source tree has only authored assets.
    if (await serveStaticIfFound([join(opts.projectRoot, 'public')], url.pathname, method, res, 0, false, undefined, {
      requestHeaders: req.headers,
      publicPrecompression: false,
      publicCacheControl: opts.publicCacheControl,
    })) return;

    // Health check
    if (url.pathname === '/__health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, framework: 'Vura', mode: 'dev' }));
      return;
    }

    if (await serveTasks(stages, scope)) return;

    // Route info
    if (url.pathname === '/' && scope.manifest.pages.length === 0 && !req.headers.accept?.includes('text/html')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        framework: 'Vura',
        mode: 'dev',
        routes: scope.manifest.api.map(r => r.methods.map(m => `${m} ${r.urlPattern}`)).flat(),
      }));
      return;
    }

    if (await serveApi(stages, scope)) return;
    if (await serveBrowserBundle(stages, scope)) return;
    if (await servePage(stages, scope)) return;

    // 404
    if ((method === 'GET' || method === 'HEAD') && req.headers.accept?.includes('text/html')) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store' });
      res.end(method === 'HEAD' ? '' : devErrorDocument('<h1>404 — Not Found</h1>', scope.reloadScript));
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
      let source = await sourceSnapshot(opts.projectRoot, GLOBAL_HOOKS_FILENAMES, sourceRoots);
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
        source = await sourceSnapshot(opts.projectRoot, GLOBAL_HOOKS_FILENAMES, sourceRoots);
        if (source.fingerprint === committedSource.fingerprint) return;
      }
      const nextManifest = await buildManifest(opts.projectRoot, config);
      const nextPages = compilePageRoutes(nextManifest.pages);
      const nextModules = newModuleCache();
      const nextBundles = newBrowserBundles();
      // Validate every rebuilt server entry and browser bundle before telling a
      // page to reload. A failed page/middleware/task import is a failed
      // generation, not a success event followed by an unusable browser refresh.
      const hooksFile = findGlobalHooksFile(opts.projectRoot);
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
      const next = await buildStandaloneApiApp(apiAppContext, nextManifest, nextModules);
      if (nextManifest.middleware && nextModules.modules.has(nextManifest.middleware)) {
        await middlewareRunner(stages, nextManifest, nextModules);
      }
      if (closed) return;
      // Saves arriving while esbuild ran invalidate the entire candidate.
      if ((await sourceSnapshot(opts.projectRoot, GLOBAL_HOOKS_FILENAMES, sourceRoots)).fingerprint !== source.fingerprint) {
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
  const stopWatching = watchStandaloneSource(opts.projectRoot, GLOBAL_HOOKS_FILENAMES, scheduleRescan, sourceRoots);
  const stopRecovery = process.platform === 'darwin'
    ? watchMissedSaves(opts.projectRoot, GLOBAL_HOOKS_FILENAMES, sourceRoots, () => {
        // Don't interrupt a pending save or the empty-file guard.
        if (rescanPromise) rescanRequested = true;
        else if (!rescanTimer) scheduleRescan();
      })
    : undefined;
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
      stopRecovery?.();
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
