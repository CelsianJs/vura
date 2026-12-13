/**
 * @celsian/vura-vite-plugin
 *
 * Vite plugin for Vura that:
 * 1. Adds dev middleware for API routes via CelsianApp.handle
 * 2. Adds dev middleware for ALL four page modes (static, server, hybrid, client),
 *    matching the production build and the standalone dev server:
 *      - static — SSR'd fresh per request (live reload; zero client JS)
 *      - server — SSR'd per request with getServerData
 *      - hybrid — SSR'd + client bundle for hydration
 *      - client — SPA shell + client bundle (boots in the browser)
 * 3. Serves on-demand client/hybrid browser bundles at /_then/pages/*.js
 *    (esbuild, mirroring the `vura build` output layout)
 * 4. Adds dev middleware for task management (/__tasks/*)
 * 5. Runs app middleware and server actions with browser fetch stubs
 * 6. Watches src/ for file changes and hot-reloads routes and browser bundles
 * 7. Scans file-based routes on startup
 */

import {
  buildManifest,
  routingOptions,
  matchApiPath,
  queryFromUrl,
  compileRoutes,
  wrapDocument,
  DEFAULT_PAGE_TITLE,
  CLIENT_PAGE_SHELL,
  clientLayoutPayload,
  layoutExportsLoader,
  formatDevErrorHtml,
  parseNodeBody,
  reportError,
  getLogger,
  runTaskOnce,
  createLocalChildDispatch,
  buildTaskEnvelope,
  createApiApp,
  createWsUpgradeHandler,
  createNoServerWebSocketServer,
  findGlobalHooksFile,
  isTaskAdminRequestAuthorized,
  nodeToWebRequest,
  parseIncomingUrl,
  serveStaticIfFound,
  writeWebResponse,
  generateClientPageEntry,
  vuraBrowserResolvePlugin,
  vuraActionsStubPlugin,
  registerActionModules,
  ACTION_ENDPOINT,
  createMiddlewareRunner,
  createVuraRenderRoute,
  createVuraStreamRoute,
  isStreamingPage,
  resolveSecurityHeaders,
  setSecurityHeaders,
  isSecurityHeader,
  taskNameFromPattern,
  taskRunConfig,
  readTaskDispatch,
} from '@celsian/vura-core';
import type {
  RouteManifest,
  PageRoute,
  RuntimeApiRoute,
  GlobalHooks,
  MiddlewareModule,
  RuntimePage,
  SecurityConfig,
  VuraConfig,
} from '@celsian/vura-core';

// CelsianApp type derived from createApiApp return — avoids needing @celsian/core as a direct dep
type CelsianApp = ReturnType<typeof createApiApp>;
import { matchDevPage, staticPathBuiltins } from '@celsian/vura-core/build';
import type { Plugin, ViteDevServer } from 'vite';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface VuraPluginOptions extends Pick<VuraConfig, 'pages' | 'api'> {
  /** Project root (default: process.cwd()) */
  root?: string;
  /** Largest API request body in bytes (vura.config `api.bodyLimit`). */
  bodyLimit?: number;
  /** Default response security headers (vura.config `security`). */
  security?: SecurityConfig;
}

/** @deprecated Use `VuraPluginOptions`, the same type. */
export type ThenPluginOptions = VuraPluginOptions;

/** The task admin check, from core so every server answers the same way. */
export { isTaskAdminRequestAuthorized };

/**
 * Build a CelsianApp from the current manifest by loading each non-task route
 * module via Vite's SSR module graph (gets HMR for free).
 *
 * Called once on startup and on every manifest rescan (file add/change/unlink).
 */
async function buildApiApp(
  manifest: RouteManifest,
  projectRoot: string,
  server: ViteDevServer,
  actionNamespace: string,
  bodyLimit?: number,
) {
  // Load each non-task route module
  const routes: RuntimeApiRoute[] = [];
  for (const route of manifest.api) {
    if (route.kind === 'task') continue; // tasks handled by /__tasks/* middleware
    const modulePath = `/${route.filePath}`;
    const mod = await server.ssrLoadModule(modulePath);
    routes.push({ ...route, module: mod as Record<string, unknown> });
  }

  // Load global hooks if the project has a _hooks.ts file
  let globalHooks: GlobalHooks | undefined;
  const hooksFile = findGlobalHooksFile(projectRoot);
  if (hooksFile) {
    const hooksMod = await server.ssrLoadModule(`/${hooksFile}`);
    const normalize = (v: unknown) =>
      v == null ? [] : Array.isArray(v) ? v : [v];
    globalHooks = {
      onRequest: normalize(hooksMod.onRequest) as GlobalHooks['onRequest'],
      onError: normalize(hooksMod.onError) as GlobalHooks['onError'],
      onResponse: normalize(hooksMod.onResponse) as GlobalHooks['onResponse'],
    };
  }

  // Inject a dev-only onError hook (appended after any user hooks) that prints
  // handler errors to the terminal so they aren't silently swallowed by celsian's
  // logger:false + 500 JSON response. Uses server.config.logger (same as Vite plugins).
  const devErrorHook = (err: unknown, req: { url?: string; raw?: { url?: string } } | undefined) => {
    const path: string = req?.url ?? req?.raw?.url ?? '(unknown path)';
    const message = err instanceof Error ? err.message : String(err);
    // Use Vite's logger so the output matches other Vite plugin messages.
    // server is captured by closure; logger is available after configureServer.
    server.config.logger.error(`  [vura] Handler error on ${path}: ${message}`, {
      error: err instanceof Error ? err : new Error(message),
    });
  };

  const mergedHooks: GlobalHooks = {
    onRequest: [...(globalHooks?.onRequest ?? [])],
    // Append dev hook after user hooks — never clobbers user hooks.
    onError: [...(globalHooks?.onError ?? []), devErrorHook],
    onResponse: globalHooks?.onResponse ?? [],
  };

  const actionModules: Record<string, Record<string, unknown>> = {};
  const formActions: Record<string, Record<string, unknown>> = {};
  const actionIds = new Set<string>();
  for (const action of manifest.actions ?? []) {
    const mod = await server.ssrLoadModule(`/${action.filePath}`);
    actionModules[`${actionNamespace}/${action.moduleId}`] = mod;
    // Native forms use a per-app map, so their public ids need no namespace.
    formActions[action.moduleId] = mod;
    for (const [name, value] of Object.entries(mod)) {
      if (typeof value === 'function') actionIds.add(`${action.moduleId}#${name}`);
    }
  }
  const enableActions = Object.keys(actionModules).length > 0;
  // Each committed generation gets its own registry namespace. The browser
  // keeps stable public ids; only this app's current allowlist can map them to
  // callable ids. Deleted exports cannot reach an older global registration,
  // and this server never clears or overwrites another app's action registry.
  mergedHooks.onRequest!.push((req) => {
    if (req.method !== 'POST' || new URL(req.url, 'http://localhost').pathname !== ACTION_ENDPOINT) return;
    const id = req.headers.get('x-vura-action');
    if (!id) return;
    req.headers.set('x-vura-action', actionIds.has(id) ? `${actionNamespace}/${id}` : `${actionNamespace}/unregistered`);
  });
  const app = createApiApp({ routes, globalHooks: mergedHooks, enableActions, formActions, bodyLimit });
  const registered = new Set(app.getRoutes().map(route => route.url));
  const compiledRoutes = compileRoutes(routes.filter(route => registered.has(route.urlPattern)));
  return { app, actionModules, compiledRoutes };
}

function realPath(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); } // not on disk: compare the resolved path
}

function isInside(directory: string, path: string): boolean {
  const rel = relative(directory, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Waits up to 100 ms for an empty `file` to be written. A writer that
 * truncates first reports the change before it writes, and the watcher drops
 * the event for the write that follows within 50 ms. Vite waits the same way
 * before a hot update.
 */
async function untilWritten(file: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    if (await stat(file).then(entry => entry.size !== 0, () => true)) return;
    await new Promise(done => setTimeout(done, 10));
  }
}

function isDirectoryOrMissing(path: string): boolean {
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    return !entry || entry.isDirectory();
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    return false;
  }
}

export function vuraPlugin(options: VuraPluginOptions = {}): Plugin {
  const bodyLimit = options.bodyLimit ?? options.api?.bodyLimit;
  let manifest: RouteManifest;
  let projectRoot: string;
  // The CelsianApp instance — rebuilt whenever the manifest is rescanned.
  let apiApp: CelsianApp | null = null;
  // Compiled API route regexes for path-existence pre-check (method-agnostic).
  // Kept in sync with apiApp — rebuilt together whenever manifest rescans.
  let compiledApiRoutes: ReturnType<typeof compileRoutes> = [];

  return {
    name: 'vite-plugin-then',
    enforce: 'pre',

    async configResolved(config) {
      projectRoot = options.root ?? config.root;
    },

    async configureServer(server: ViteDevServer) {
      // First middleware: the production server's default security headers,
      // so dev and prod agree. Anything written later replaces them.
      const securityHeaders = resolveSecurityHeaders(options.security);
      server.middlewares.use((_req, res, next) => {
        setSecurityHeaders(res, securityHeaders);
        next();
      });

      // Scan routes on startup
      manifest = await buildManifest(projectRoot, options);
      console.log(`  [vura] Scanned ${manifest.api.length} API routes, ${manifest.pages.length} pages`);

      const logger = getLogger();
      let closed = false;
      let ownedActionIds: string[] = [];
      function commitActions(modules: Record<string, Record<string, unknown>>) {
        registerActionModules(modules);
        const previousIds = ownedActionIds;
        ownedActionIds = Object.entries(modules).flatMap(([moduleId, mod]) =>
          Object.entries(mod).filter(([, value]) => typeof value === 'function').map(([name]) => `${moduleId}#${name}`));
        // The native registry is a Symbol.for Map (the cross-bundle contract).
        // It has no public remove API. Delete only ids this server registered,
        // never clear shared state or retain obsolete source generations.
        const registry = (globalThis as Record<symbol, unknown>)[Symbol.for('vura.actions.registry')] as Map<string, unknown> | undefined;
        for (const id of previousIds) registry?.delete(id);
      }
      server.httpServer?.once('close', () => { closed = true; commitActions({}); });

      // Build the initial CelsianApp and compile route regexes for 404 pre-check
      const actionServerId = `vite:${crypto.randomUUID()}`;
      const initialApp = await buildApiApp(manifest, projectRoot, server, `${actionServerId}:0`, bodyLimit);
      commitActions(initialApp.actionModules);
      apiApp = initialApp.app;
      compiledApiRoutes = initialApp.compiledRoutes;

      function apiForPath(pathname: string): CelsianApp | null {
        return matchApiPath(compiledApiRoutes, pathname) ? apiApp : null;
      }

      // ── Browser page bundles (client/hybrid) — on-demand esbuild, dev cache ──
      // Mirrors the standalone dev server and `vura build`: each client/hybrid
      // page gets a bundle served at /_then/pages/<file>.js, referenced from the
      // page shell. The bundle is a generateClientPageEntry() wrapper that calls
      // mount() (client) / hydrate() (hybrid) — bundling the raw page module
      // alone would leave the shell at "Loading..." forever.
      const browserScriptPath = (page: PageRoute): string =>
        '/_then/pages/' + page.filePath.replace(/^src\/pages\//, '').replace(/\.(tsx|jsx|ts|js)$/, '.js');

      const browserBundleCache = new Map<string, string>();
      let sourceRevision = 0;

      async function bundleBrowserPage(page: PageRoute): Promise<string> {
        const cached = browserBundleCache.get(page.filePath);
        if (cached !== undefined) return cached;
        const revision = sourceRevision;

        const { build: esbuild } = await import('esbuild');
        const absPath = resolve(projectRoot, page.filePath);

        let jsxImportSource = '@celsian/vura-core';
        try {
          await import('what-framework/jsx-runtime');
          jsxImportSource = 'what-framework';
        } catch { /* not installed — keep default */ }

        const result = await esbuild({
          stdin: {
            contents: generateClientPageEntry(`./${basename(absPath)}`, page.mode as 'client' | 'hybrid', {
              dev: true,
              layoutImportSpecifiers: (page.layouts ?? []).map((layout) => {
                const specifier = relative(dirname(absPath), resolve(projectRoot, layout)).replace(/\\/g, '/');
                return specifier.startsWith('.') ? specifier : `./${specifier}`;
              }),
            }),
            resolveDir: dirname(absPath),
            sourcefile: '__vura-client-entry__.js',
            loader: 'js',
          },
          bundle: true,
          format: 'esm',
          target: 'es2022',
          platform: 'browser',
          write: false,
          outfile: 'page.js',
          jsx: 'automatic',
          jsxImportSource,
          metafile: true,
          plugins: [
            ...(page.mode === 'hybrid' && /\/[:*]/.test(page.urlPattern) ? [staticPathBuiltins(new Set([absPath]))] : []),
            vuraBrowserResolvePlugin(),
            vuraActionsStubPlugin({ projectRoot }),
          ],
          nodePaths: [join(projectRoot, 'node_modules')],
        });

        const text = result.outputFiles[0]!.text;
        if (revision === sourceRevision) browserBundleCache.set(page.filePath, text);
        return text;
      }

      // Watch route, action, middleware and shared browser dependencies.
      const srcDir = resolve(projectRoot, 'src');
      const { pagesDir, apiDir } = routingOptions(projectRoot, options);
      const apiRoot = resolve(projectRoot, apiDir);
      const sourceRoots = [...new Set([srcDir, resolve(projectRoot, pagesDir), apiRoot])];
      const privateRoots = [join(srcDir, 'actions'), join(srcDir, 'api'), apiRoot];
      server.watcher.add(sourceRoots);

      // Open ws connection count — used by the rescan notice below.
      let openWsConnections = 0;
      let rebuild: Promise<void> | undefined;
      // Files changed since a rebuild last loaded them, as Vite's module graph
      // keys them.
      const changedFiles = new Set<string>();
      const rebuildSources = async () => {
        // Multiple events share one loop; an obsolete build never registers
        // actions or swaps the live app/manifest.
        await new Promise<void>(done => setImmediate(done));
        let revision: number;
        do {
          revision = sourceRevision;
          const files = [...changedFiles];
          changedFiles.clear();
          await Promise.all(files.map(untilWritten));
          // Vite invalidates its SSR module graph only once every plugin's
          // watchChange hook has settled, which can be after this loads the
          // module. The app would keep the old module, and the watcher sends
          // one event per write. So invalidate the changed files first.
          const graph = server.environments.ssr.moduleGraph;
          for (const file of files) {
            for (const mod of graph.getModulesByFile(file) ?? []) graph.invalidateModule(mod);
          }
          try {
            const nextManifest = await buildManifest(projectRoot, options);
            const nextApp = await buildApiApp(nextManifest, projectRoot, server, `${actionServerId}:${revision}`, bodyLimit);
            if (closed) return;
            if (revision !== sourceRevision) continue;
            commitActions(nextApp.actionModules);
            apiApp = nextApp.app;
            manifest = nextManifest;
            compiledApiRoutes = nextApp.compiledRoutes;
            browserBundleCache.clear();
            // The rebuilt app has a NEW wsRegistry; peers connected before this
            // rescan stay in the old one, so broadcasts split until reconnect.
            if (openWsConnections > 0) {
              console.log('  [vura] routes re-scanned — open WebSocket clients keep their old room registry; reconnect to rejoin');
            }
          } catch (err) {
            console.error(`  [vura] route re-scan failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        } while (revision !== sourceRevision);
      };
      const rescanOnChange = (file: string) => {
        if (!sourceRoots.some(dir => isInside(dir, resolve(file)))) return;
        changedFiles.add(resolve(file).split(sep).join('/'));
        sourceRevision++;
        browserBundleCache.clear();
        if (!rebuild) {
          rebuild = rebuildSources().finally(() => { rebuild = undefined; });
        }
        return rebuild;
      };

      server.watcher.on('change', rescanOnChange);
      server.watcher.on('add', rescanOnChange);
      server.watcher.on('unlink', rescanOnChange);

      function withoutBase(pathname: string): string {
        const base = server.config.base;
        return base !== '/' && pathname.startsWith(base) ? '/' + pathname.slice(base.length) : pathname;
      }

      function parseReqUrl(req: IncomingMessage, res: ServerResponse): URL | null {
        const parsed = parseIncomingUrl(req.url, req.headers.host, req.method);
        if (!parsed) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'private, no-store');
          res.end(JSON.stringify({ error: 'Bad Request' }));
        }
        return parsed;
      }

      // Vite's default source server can serve private modules directly,
      // bypassing the browser bundle's action stubs. This HTTP-only boundary
      // blocks normal, ?raw, encoded and /@fs URLs; ssrLoadModule still loads
      // the real modules internally. Real paths cover symlinked sources too.
      async function checkSource(req: IncomingMessage, res: ServerResponse, next: () => void | Promise<void>, destination?: URL): Promise<void> {
        // Requests arriving during an edit observe one fully committed source
        // generation, including action deletions and shared dependency edits.
        if (rebuild) await rebuild;
        const parsed = destination ?? parseReqUrl(req, res);
        if (!parsed) return;
        const requestPath = parsed.pathname;
        let pathname = requestPath;
        try {
          // Nested escaping must never turn a private-source path into a
          // fallback to Vite's less restrictive URL decoding.
          for (let i = 0; i < 8; i++) {
            const decoded = decodeURIComponent(pathname);
            if (decoded === pathname) break;
            pathname = decoded;
          }
        } catch {
          res.statusCode = 400;
          res.end('Invalid source path');
          return;
        }
        pathname = withoutBase(pathname);
        const source = pathname.startsWith('/@fs/')
          ? pathname.slice('/@fs'.length)
          : resolve(projectRoot, '.' + pathname);
        const candidates = [realPath(source)];
        // Vite serves publicDir files at / rather than /public/. A public
        // symlink must not offer a second route to private server source.
        let publicPath: string | undefined;
        if (!pathname.startsWith('/@fs/') && server.config.publicDir) {
          const publicName = decodeURIComponent(withoutBase(requestPath));
          publicPath = realPath(resolve(server.config.publicDir, '.' + publicName));
          candidates.push(publicPath);
          if (publicName !== pathname) candidates.push(realPath(resolve(server.config.publicDir, '.' + pathname)));
        }
        const privateDirectories = privateRoots.map(realPath);
        const privateFiles = [manifest.middleware, findGlobalHooksFile(projectRoot), ...(manifest.actions ?? []).map(action => action.filePath), ...manifest.api.map(route => route.filePath)]
          .filter((file): file is string => typeof file === 'string')
          .map(file => realPath(resolve(projectRoot, file)));
        const privateCandidates = candidates.filter(candidate =>
          privateDirectories.some(dir => isInside(dir, candidate)) || privateFiles.includes(candidate) ||
          /^middleware\.(?:tsx?|jsx?|mts|mjs)$/.test(relative(realPath(srcDir), candidate)));
        if (privateCandidates.length > 0 ||
          privateRoots.some(dir => isInside(dir, resolve(source)))) {
          const matched = apiForPath(requestPath);
          // A public asset or API handler can share the API directory's URL.
          // Handle it here so a miss never falls through to Vite's source server.
          const publicRead = (req.method === 'GET' || req.method === 'HEAD') && publicPath && isFile(publicPath);
          if ((matched || publicRead) && !pathname.startsWith('/@fs/') && isInside(apiRoot, source) &&
              [source, ...privateCandidates].every(path => !privateFiles.includes(path) && isDirectoryOrMissing(path))) {
            if (destination) return next();
            return runProjectMiddleware(req, res, () => servePublicOrApi(matched, req, res, parsed));
          }
          return denySource(res);
        }
        return next();
      }
      server.middlewares.use((req, res, next) => checkSource(req, res, next));

      // ─── WebSocket upgrades for hot routes ───
      // Vite's own HMR websocket shares this HTTP server: its listener only
      // claims upgrades whose sec-websocket-protocol is vite-hmr/vite-ping at
      // the HMR base path (vite@6 createWebSocketServer). Our handler returns
      // WITHOUT touching the socket for those — and for any path that matches
      // no hot route (onUnmatched: 'ignore') — so co-listeners stay functional.
      const hasHotWsRoutes = () =>
        manifest.api.some((r) => r.kind === 'hot' && r.hasWebsocket);
      let wsMod: unknown;
      try {
        wsMod = await import('ws');
      } catch {
        // 'ws' is an optional peer dep — warn only when the project actually
        // has websocket hot routes that would silently not work.
        if (hasHotWsRoutes()) {
          console.warn(
            '  [vura] Hot routes export websocket() but the "ws" package is not installed. ' +
            'Install it with: pnpm add ws (or npm install ws). WebSocket upgrades are disabled in dev.',
          );
        }
      }
      if (wsMod !== undefined && server.httpServer) {
        const wss = createNoServerWebSocketServer(wsMod);
        const upgradeHandler = createWsUpgradeHandler({
          wss,
          // Re-read the manifest closure on every upgrade — rescanOnChange
          // keeps it fresh, so hot routes added/renamed mid-session connect
          // without rewiring.
          getWsRoutes: () =>
            compileRoutes(manifest.api.filter((r) => r.kind === 'hot' && r.hasWebsocket)),
          // ssrLoadModule → edits to the route file apply on next connection.
          loadModule: (route) => server.ssrLoadModule(`/${route.filePath}`),
          // apiApp is rebuilt on rescan — always use the LATEST app's registry.
          // Non-null: apiApp is built above before this handler is wired.
          getWsRegistry: () => apiApp!.wsRegistry,
          onUnmatched: 'ignore',
          onOpen: () => { openWsConnections++; },
          onClose: () => { openWsConnections--; },
        });
        server.httpServer.on('upgrade', (req, socket, head) => {
          // Vite HMR/ping traffic is Vite's — never touch it (cheap check
          // first). The header is a comma-separated subprotocol list: compare
          // exact trimmed tokens so e.g. `x-vite-hmr` is NOT mistaken for it.
          const protocol = req.headers['sec-websocket-protocol'];
          const isViteTraffic = typeof protocol === 'string' &&
            protocol.split(',').some((p) => {
              const token = p.trim();
              return token === 'vite-hmr' || token === 'vite-ping';
            });
          if (isViteTraffic) return;
          upgradeHandler(req, socket, head);
        });
      }

      // Middleware runs before Vura routes and Vite's static serving. Build a
      // headers-only Request: converting/reading a POST body here would consume
      // the stream before Celsian's API/action handler gets it.
      async function runProjectMiddleware(
        req: IncomingMessage,
        res: ServerResponse,
        next: () => void | Promise<void>,
      ): Promise<void> {
        try {
          if (!manifest.middleware) return next();
          const mod = await server.ssrLoadModule(`/${manifest.middleware}`);
          const runner = createMiddlewareRunner(mod as MiddlewareModule);
          const url = parseReqUrl(req, res);
          if (!url) return;
          const headers = new Headers();
          for (const [name, value] of Object.entries(req.headers)) {
            if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
          }
          const outcome = await runner.run(new Request(url, { method: req.method ?? 'GET', headers }), url);
          if (outcome.response) {
            const response = new Response(outcome.response.body, outcome.response);
            response.headers.set('cache-control', 'private, no-store');
            await writeWebResponse(res, response);
            return;
          }
          // Apply to the Node response, not a Celsian fast-response snapshot.
          for (const [name, value] of outcome.headers ?? []) {
            if (!res.hasHeader(name) || isSecurityHeader(securityHeaders, name)) res.setHeader(name, value);
          }
          if (outcome.rewrittenRequest) {
            const target = new URL(outcome.rewrittenRequest.url);
            res.setHeader('cache-control', 'private, no-store');
            // Recheck server-only files and symlinks. Never pass a rewrite
            // to Vite's source, transform or HTML fallback middlewares.
            if (withoutBase(target.pathname) !== target.pathname) return denySource(res);
            return await checkSource(req, res, () =>
              servePublicOrApi(apiForPath(target.pathname), req, res, target, true), target);
          }
          return next();
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          reportError(error, { method: req.method ?? 'GET', path: req.url ?? '/' }, logger);
          // A broken guard must not silently turn into an unguarded page.
          if (!res.writableEnded) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.setHeader('Cache-Control', 'private, no-store');
            res.end('Middleware failed');
          }
        }
      }
      server.middlewares.use(runProjectMiddleware);

      // ─── Task management middleware ───
      server.middlewares.use(async (req, res, next) => {
        const url = parseReqUrl(req, res);
        if (!url) return;

        const method = (req.method ?? 'GET').toUpperCase();

        if (url.pathname !== '/__tasks' && !url.pathname.startsWith('/__tasks/')) {
          return next();
        }

        if (!isTaskAdminRequestAuthorized(req.headers, req.socket?.remoteAddress)) {
          res.statusCode = 403;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'Forbidden' }));
          return;
        }

        const taskRoutes = manifest.api.filter(r => r.kind === 'task');

        if (url.pathname === '/__tasks' && method === 'GET') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({
            tasks: taskRoutes.map(r => ({
              name: r.urlPattern,
              methods: r.methods,
              config: r.config,
            })),
          }));
          return;
        }

        if (url.pathname.startsWith('/__tasks/') && method === 'POST') {
          const taskName = url.pathname.slice('/__tasks/'.length);
          const taskRoute = taskRoutes.find(r => taskNameFromPattern(r.urlPattern) === taskName);
          if (!taskRoute) {
            res.statusCode = 404;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'Task not found: ' + taskName }));
            return;
          }

          try {
            const modulePath = `/${taskRoute.filePath}`;
            const mod = await server.ssrLoadModule(modulePath);
            const handlerFn = mod.POST;
            if (typeof handlerFn !== 'function') {
              res.statusCode = 400;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: 'Task must export POST handler' }));
              return;
            }

            const dispatch = readTaskDispatch(await parseNodeBody(req), req.headers);
            // What the Node server hands the runner: the platform wrapper's runId
            // and persisted steps for replay, and an in-process child dispatcher
            // for step.waitForTask when no durable platform is present.
            const localChildDispatch = createLocalChildDispatch(async (childName) => {
              const childRoute = taskRoutes.find(r => taskNameFromPattern(r.urlPattern) === childName);
              return childRoute && { config: childRoute.config, module: await server.ssrLoadModule(`/${childRoute.filePath}`) };
            });

            const runResult = await runTaskOnce({
              name: taskName,
              config: taskRunConfig(taskRoute.config),
              handler: handlerFn as (ctx: { attempt: number; input: unknown }) => unknown,
              inputSchema: dispatch.cron ? undefined : mod.input,
            }, {
              input: dispatch.input,
              runId: dispatch.runId,
              steps: dispatch.steps,
              hasPlatform: dispatch.platform ? true : undefined,
              localChildDispatch,
            });

            if (runResult.validationError) {
              res.statusCode = runResult.validationError.statusCode;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify(runResult.validationError.body));
              return;
            }

            // Additive envelope + legacy status/result for backward compatibility.
            const envelope = buildTaskEnvelope(taskName, runResult);
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ ...envelope, status: runResult.status, ...(runResult.error !== undefined ? { error: runResult.error } : {}) }));
          } catch (err) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
          }
          return;
        }

        return next();
      });

      // ─── API route middleware (served by CelsianApp.handle) ───
      function denySource(res: ServerResponse) {
        res.statusCode = 403;
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('Server-only source');
      }

      async function servePublicOrApi(app: CelsianApp | null, req: IncomingMessage, res: ServerResponse, url: URL, rewritten = false) {
        try {
          if (server.config.publicDir && await serveStaticIfFound(
            [server.config.publicDir], withoutBase(url.pathname), req.method ?? 'GET', res, 0, !!manifest.middleware,
            undefined, { requestHeaders: rewritten ? {} : req.headers, publicPrecompression: false },
          )) return;
          if (!app && rewritten) {
            return servePage(req, res, () => {
              res.statusCode = 404;
              res.end('Not Found');
            }, url);
          }
          if (!app) return denySource(res);
          const webReq = nodeToWebRequest(req, url);
          let webRes = await app.handle(webReq);
          if (rewritten) {
            webRes = new Response(webRes.body, webRes);
            webRes.headers.set('cache-control', 'private, no-store');
          }
          // Once a route matches, its response is final, including 404 and 405.
          await writeWebResponse(res, webRes);
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          reportError(error, { method: req.method ?? 'GET', path: url.pathname }, logger);
          if (!res.writableEnded) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: error.message }));
          }
        }
      }
      server.middlewares.use((req, res, next) => {
        const url = parseReqUrl(req, res);
        if (!url) return;
        const isAction = url.pathname === ACTION_ENDPOINT && (manifest.actions?.length ?? 0) > 0;
        const matched = isAction ? apiApp : apiForPath(url.pathname);
        if (!matched) return next();
        return servePublicOrApi(matched, req, res, url);
      });

      // ─── Browser page bundle middleware (client/hybrid) ───
      // Serves the on-demand esbuild bundles at /_then/pages/*.js, mirroring the
      // production /_then/pages/*.js layout emitted by `vura build`.
      server.middlewares.use(async (req, res, next) => {
        const url = parseReqUrl(req, res);
        if (!url) return;
        const method = (req.method ?? 'GET').toUpperCase();
        if (method !== 'GET') return next();
        if (!url.pathname.startsWith('/_then/pages/') || !url.pathname.endsWith('.js')) {
          return next();
        }
        const target = manifest.pages.find(
          p => (p.mode === 'client' || p.mode === 'hybrid') && browserScriptPath(p) === url.pathname,
        );
        if (!target) return next();
        try {
          const code = await bundleBrowserPage(target);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end(code);
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          reportError(error, { method: 'GET', path: url.pathname }, logger);
          if (!res.writableEnded) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'text/javascript');
            res.end(`console.error(${JSON.stringify('[vura] client bundle failed: ' + error.message)});`);
          }
        }
      });

      // ─── Page middleware (all four modes: static, server, hybrid, client) ───
      // Matches the standalone dev server and the production build:
      //   - client — serve the SPA shell + browser bundle (no SSR; SSR'ing a
      //     client page would run hooks like useSignal outside a component and 500)
      //   - static/server/hybrid — SSR the component fresh per request; hybrid
      //     also loads its browser bundle so hydrate() runs against the SSR'd DOM.
      async function servePage(req: IncomingMessage, res: ServerResponse, next: () => void, destination?: URL) {
        const url = destination ?? parseReqUrl(req, res);
        if (!url) return;
        const method = (req.method ?? 'GET').toUpperCase();

        if (method !== 'GET' && method !== 'HEAD') return next();
        // Skip API routes, static assets, Vite internals
        if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/@') || url.pathname.startsWith('/__')) {
          return next();
        }
        if (server.config.publicDir) {
          try {
            const file = resolve(server.config.publicDir, '.' + decodeURIComponent(url.pathname));
            if (isInside(realPath(server.config.publicDir), realPath(file)) && isFile(file)) return next();
          } catch { /* Missing files remain routable. */ }
        }
        // Authored pages may contain dots, including catch-all parameters.
        // Unmatched files fall through to Vite's public/static serving.
        try {
          const matched = await matchDevPage(manifest.pages, url.pathname, file => server.ssrLoadModule('/' + file));
          if (!matched) return next();
          const pageMode = matched.page.mode;
          const modulePath = `/${matched.page.filePath}`;
          const mod = await server.ssrLoadModule(modulePath);
          const pageConfig = mod.page ?? {};

          // Client pages render entirely in the browser: serve the shell +
          // bundle. SSR'ing them here would call hooks (useSignal, useState)
          // outside a component context and 500.
          // Its layouts' loaders run as `vura build` runs them.
          if (pageMode === 'client') {
            const layoutModules = await Promise.all(
              (matched.page.layouts ?? []).map((layoutPath) =>
                layoutExportsLoader(projectRoot, layoutPath) ? server.ssrLoadModule(`/${layoutPath}`) : undefined,
              ),
            );
            const html = wrapDocument(CLIENT_PAGE_SHELL, {
              title: pageConfig.title ?? DEFAULT_PAGE_TITLE,
              meta: pageConfig.meta ?? [],
              styles: pageConfig.styles ?? [],
              scripts: [...(pageConfig.scripts ?? []), browserScriptPath(matched.page)],
              head: pageConfig.head ?? '',
              lang: pageConfig.lang,
              dir: pageConfig.dir,
              bodyEnd: await clientLayoutPayload(matched.page, layoutModules),
            });
            res.statusCode = 200;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.setHeader('Cache-Control', 'private, no-store');
            res.end(method === 'HEAD' ? undefined : html);
            return;
          }

          const Component = mod.default;
          if (typeof Component !== 'function') {
            return next();
          }

          const layoutModules: NonNullable<RuntimePage['layoutModules']> = [];
          for (const layout of matched.page.layouts ?? []) {
            const layoutMod = await server.ssrLoadModule(`/${layout}`);
            // Preserve loader-only segments; the runtime ignores a missing
            // component while retaining its loader scope and payload position.
            layoutModules.push({ ...layoutMod, default: layoutMod.default });
          }
          // Dev SSRs every non-client mode fresh, without ISR. Use the same
          // runtime as a built server for hooks, loaders, layouts and payloads.
          const runtimePage: RuntimePage = {
            ...matched.page,
            mode: 'server',
            config: { ...matched.page.config, revalidate: undefined },
            module: { ...mod, default: Component },
            layoutModules,
          };
          const routeMatch = {
            path: url.pathname,
            query: queryFromUrl(url),
            config: { mode: 'server' as const },
            route: { path: url.pathname, page: { mode: 'server' as const }, vura: runtimePage },
            params: matched.params,
            request: nodeToWebRequest(req, url),
          };
          const renderOptions = {
            extraScripts: () => pageMode === 'hybrid' ? [browserScriptPath(matched.page)] : [],
          };
          if (isStreamingPage(runtimePage)) {
            await writeWebResponse(res, await createVuraStreamRoute(renderOptions)(routeMatch));
            return;
          }
          const result = await createVuraRenderRoute(renderOptions)(routeMatch);
          res.statusCode = result.status;
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.setHeader('Cache-Control', 'private, no-store');
          for (const [name, value] of Object.entries(result.headers ?? {})) res.setHeader(name, value);
          res.end(method === 'HEAD' ? undefined : result.html);
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          reportError(error, { method: 'GET', path: url.pathname }, logger);
          if (!res.writableEnded) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.setHeader('Cache-Control', 'private, no-store');
            res.end(method === 'HEAD' ? undefined : formatDevErrorHtml(error));
          }
        }
      }
      server.middlewares.use((req, res, next) => servePage(req, res, next));
    },
  };
}

/** @deprecated Use `vuraPlugin`, the same function. */
export const thenPlugin = vuraPlugin;

export default vuraPlugin;
