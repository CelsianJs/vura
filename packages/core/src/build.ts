/**
 * The default build emits both the Node entry and the platform functions.
 * generateServerEntry writes inspectable wiring in entry.source.mjs, which
 * esbuild bundles into dist/server/entry.js. startVuraServer owns cron and
 * /__tasks; generateTaskEntry handles serverless task invocations.
 *
 * buildWorkerPages is a separate target: an incomplete Worker is an error,
 * never permission to publish a deployment without its required Node entry.
 */

import type { PluginBuild } from 'esbuild';
import { copyFile, writeFile, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, dirname, extname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMissingDir, type RouteManifest, type ApiRoute, type PageRoute } from './manifest.js';
import { checkBodyLimit, checkCacheMaxEntries, checkPublicCacheControl, type VuraConfig, type AdapterBuildContext } from './config.js';
import type { VuraCacheConfig } from './runtime/cache.js';
import { vuraCoreRuntimeShimContents } from './runtime-shim.js';
import { readNodeManifest } from './node-manifest.js';
import { HOOK_HELPERS_SOURCE, RUN_API_REQUEST_SOURCE } from './hooks.js';
import { VALIDATE_REQUEST_SOURCE } from './validation.js';
import { QUERY_FROM_URL_SOURCE, ROUTE_PARAMS_SOURCE } from './match.js';
import { PARSE_BODY_SOURCE } from './body-parser.js';
import { taskNameFromPattern } from './task-route.js';
import { checkSecurityConfig, resolveSecurityHeaders, securityHeadersSource, type SecurityConfig } from './security-headers.js';
import { hashKey, type BuildCache } from './build-cache.js';
import { emitPlatformFunctions, FUNCTION_SOURCES_DIR, serverlessPagesOf } from './function-build.js';
import { NODE_REQUIRE_BANNER, UNAVAILABLE, WORKER_CONDITIONS, WORKER_MAIN_FIELDS, nodeBuiltinsPlugin, workerNodeBuiltinsPlugin } from './node-builtins.js';
import type { FunctionArtifact } from '@celsian/vura-contract';


const CORE_PACKAGE_DIR = dirname(fileURLToPath(import.meta.url));

/** The text of dist/manifest.json. It names the version of this package, so a host can tell which builds have a fix. */
function manifestText({ vuraVersion: _older, ...manifest }: RouteManifest): string {
  const { version } = JSON.parse(readFileSync(join(CORE_PACKAGE_DIR, '..', 'package.json'), 'utf8')) as { version: string };
  return JSON.stringify({ ...manifest, vuraVersion: version }, null, 2);
}

function coreModuleFile(moduleName: string): string {
  const tsPath = join(CORE_PACKAGE_DIR, `${moduleName}.ts`);
  if (existsSync(tsPath)) return tsPath;
  return join(CORE_PACKAGE_DIR, `${moduleName}.js`);
}

function vuraCoreSelfResolvePlugin() {
  return {
    name: 'vura-core-self-resolve',
    setup(build: PluginBuild) {
      build.onResolve({ filter: /^@celsian\/vura-core\/(jsx-runtime|jsx-dev-runtime)$/ }, () => ({
        path: coreModuleFile('jsx-runtime'),
      }));
      // The browser-safe subpath resolves to the real module: it has no Node
      // built-ins, so a server bundle can take it as-is.
      build.onResolve({ filter: /^@celsian\/vura-core\/client$/ }, () => ({
        path: coreModuleFile('client'),
      }));
      build.onResolve({ filter: /^@celsian\/vura-core$/ }, () => ({
        path: '@celsian/vura-core',
        namespace: 'vura-core-runtime-shim',
      }));
      build.onLoad({ filter: /.*/, namespace: 'vura-core-runtime-shim' }, () => ({
        loader: 'js',
        resolveDir: CORE_PACKAGE_DIR,
        contents: vuraCoreRuntimeShimContents({ packageDir: CORE_PACKAGE_DIR }),
      }));
    },
  };
}

// ─── Global Hooks File Convention ───
// The production server supports global hooks via a conventional file:
//   src/api/_hooks.ts  (or .js, .mjs)
// This file should export hook arrays:
//   export const onRequest = [(req, reply) => { ... }];
//   export const onError = [(error, req, reply) => { ... }];
//   export const onResponse = [(req, reply, info) => { ... }];

/** The files, relative to the project root, Vura reads global hooks from, first match wins. */
export const GLOBAL_HOOKS_FILENAMES: readonly string[] = [
  'src/api/_hooks.ts',
  'src/api/_hooks.js',
  'src/api/_hooks.mjs',
  'src/hooks.ts',
  'src/hooks.js',
  'src/hooks.mjs',
];

/** The project's global hooks file, relative to its root, or null. Every target and `vura dev` use this. */
export function findGlobalHooksFile(projectRoot: string): string | null {
  for (const filename of GLOBAL_HOOKS_FILENAMES) {
    if (existsSync(join(projectRoot, filename))) {
      return filename;
    }
  }
  return null;
}

// ─── Server Entry Generator ───

/**
 * Generate a THIN wiring file for the production server entry.
 *
 * The emitted source imports route/page modules (pre-bundled to dist/server/)
 * and calls startVuraServer() from @celsian/vura-core.  It is NOT directly
 * runnable — build() esbuild-bundles it (bundle:true) to produce the final
 * self-contained dist/server/entry.js.
 *
 * Global hooks are wired via a conventional file (src/api/_hooks.ts or src/hooks.ts).
 *
 * Task routes are passed in apiRoutes; startVuraServer wires them to cron
 * and the /__tasks admin layer.
 *
 * cacheConfig (vura.config `cache`) is wired into the entry as non-secret
 * literals only (store/dir/maxEntries/cdn ids). Secrets are always read from
 * env at runtime (VURA_REVALIDATE_SECRET / VURA_CDN_API_TOKEN); `redis` is a
 * build error (live client not serializable — use createVuraCache instead).
 */
export function generateServerEntry(manifest: RouteManifest, projectRoot: string, globalHooksFile?: string | null, cacheConfig?: VuraCacheConfig, bodyLimit?: number, security?: SecurityConfig, publicCacheControl?: string, publicVariantsDir?: string): string {
  manifest = readNodeManifest(manifest);
  // Reset used var names for each server entry generation
  _usedVarNames.clear();

  const lines: string[] = [];
  const serverPages = manifest.pages.filter(p => p.mode === 'server' || p.mode === 'hybrid');

  // Pre-compute var names so each route/page gets a stable name
  const routeVarNames = new Map<string, string>();
  for (const route of manifest.api) {
    routeVarNames.set(route.filePath, routeToVarName(route));
  }
  const pageVarNames = new Map<string, string>();
  for (const page of serverPages) {
    pageVarNames.set(page.filePath, pageToVarName(page));
  }

  // Collect unique layout files used by server pages
  const layoutVarNames = new Map<string, string>();
  for (const page of serverPages) {
    if (page.layouts) {
      for (const layoutPath of page.layouts) {
        if (!layoutVarNames.has(layoutPath)) {
          layoutVarNames.set(layoutPath, layoutToVarName(layoutPath));
        }
      }
    }
  }

  // ── Imports ──
  lines.push("import { startVuraServer } from '@celsian/vura-core';");
  lines.push("import { fileURLToPath as _fileURLToPath } from 'node:url';");
  lines.push("import { resolve as _resolve, dirname as _dirname } from 'node:path';");

  // Import API route handlers
  for (const route of manifest.api) {
    const varName = routeVarNames.get(route.filePath)!;
    const importPath = `./${relative('dist/server', join('dist/server/api', route.filePath.replace(/^src\/api\//, '')))}`.replace(/\.([mc])?tsx?$/, '.$1js').replace(/\\/g, '/');
    lines.push(`import * as ${varName} from ${JSON.stringify(importPath)};`);
  }

  // Import server-mode page modules
  for (const page of serverPages) {
    const varName = pageVarNames.get(page.filePath)!;
    const importPath = `./${relative('dist/server', join('dist/server/pages', page.filePath.replace(/^src\/pages\//, '')))}`.replace(/\.([mc])?tsx?$/, '.$1js').replace(/\\/g, '/');
    lines.push(`import * as ${varName} from ${JSON.stringify(importPath)};`);
  }

  // Import layout modules
  for (const [layoutPath, varName] of layoutVarNames) {
    const importPath = `./${relative('dist/server', join('dist/server/pages', layoutPath.replace(/^src\/pages\//, '')))}`.replace(/\.([mc])?tsx?$/, '.$1js').replace(/\\/g, '/');
    lines.push(`import * as ${varName} from ${JSON.stringify(importPath)};`);
  }

  // Import project middleware if present (convention: src/middleware.ts).
  // Bundled to dist/server/middleware.js alongside the entry.
  if (manifest.middleware) {
    lines.push("import * as _middlewareMod from './middleware.js';");
  }

  // Import server-action modules (convention: src/actions/*).
  // Bundled to dist/server/actions/ alongside the entry. Importing them here is
  // what puts them in the registry: an action nobody imported cannot be called.
  const actionModules = manifest.actions ?? [];
  const actionVarNames = new Map<string, string>();
  actionModules.forEach((mod, index) => {
    const varName = `_action${index}`;
    actionVarNames.set(mod.moduleId, varName);
    const outRel = mod.filePath
      .replace(/^src\/actions\//, '')
      .replace(/\.([mc])?[tj]sx?$/, '.js');
    lines.push(`import * as ${varName} from ${JSON.stringify(`./actions/${outRel}`)};`);
  });

  // Import global hooks file if present (convention: src/api/_hooks.ts or src/hooks.ts)
  if (globalHooksFile) {
    const hooksImportPath = `./${relative('dist/server', join('dist/server/api', globalHooksFile.replace(/^src\/api\//, '').replace(/^src\//, '')))}`.replace(/\.([mc])?tsx?$/, '.$1js').replace(/\\/g, '/');
    lines.push(`import * as _globalHooksMod from ${JSON.stringify(hooksImportPath)};`);
  }

  // ── Body ──
  lines.push('');
  lines.push('const _dirname_entry = _dirname(_fileURLToPath(import.meta.url));');
  lines.push("const _publicDir = _resolve(_dirname_entry, '..', 'public');");
  lines.push("const _staticDir = _resolve(_dirname_entry, '..', 'static');");
  if (globalHooksFile) {
    lines.push('');
    lines.push('function _hookLists(mod) {');
    lines.push('  const list = (name) => { const value = mod[name]; return value ? (Array.isArray(value) ? value : [value]) : []; };');
    lines.push("  return { onRequest: list('onRequest'), onError: list('onError'), onResponse: list('onResponse') };");
    lines.push('}');
  }
  lines.push('');
  lines.push('await startVuraServer({');
  lines.push('  port: parseInt(process.env.PORT || \'3000\', 10),');
  if (bodyLimit !== undefined) lines.push(`  bodyLimit: ${checkBodyLimit(bodyLimit, 'vura.config api.bodyLimit')},`);
  if (security !== undefined) lines.push(`  security: ${JSON.stringify(checkSecurityConfig(security, 'vura.config security'))},`);
  if (publicCacheControl !== undefined) lines.push(`  publicCacheControl: ${JSON.stringify(checkPublicCacheControl(publicCacheControl, 'vura.config static.publicCacheControl'))},`);

  // apiRoutes — all routes (task routes wired to cron + /__tasks admin by startVuraServer)
  lines.push('  apiRoutes: [');
  for (const route of manifest.api) {
    const varName = routeVarNames.get(route.filePath)!;
    lines.push(`    { urlPattern: ${JSON.stringify(route.urlPattern)}, filePath: ${JSON.stringify(route.filePath)}, methods: ${JSON.stringify(route.methods)}, kind: ${JSON.stringify(route.kind)}, hasWebsocket: ${!!route.hasWebsocket}, config: ${JSON.stringify(route.config ?? {})}, module: ${varName} },`);
  }
  lines.push('  ],');

  // pages
  // Hybrid pages ARE served in production (self-host audit A12): the build
  // prerenders them into dist/static and emits a hydration bundle, and the
  // entry's static layer serves both. The remaining true limitation: the
  // runtime pages handler registers only mode === 'server' pages
  // (buildWhatRoutes filters them), so a hybrid page with dynamic params has
  // no per-request SSR — only its literal prerendered pattern path exists on
  // disk, and param-bearing requests fall through to the pagesHandler, which
  // has no route for them. Warn for exactly that case.
  const dynamicHybridPages = serverPages.filter(
    p => p.mode === 'hybrid' && /[:*]/.test(p.urlPattern),
  );
  if (dynamicHybridPages.length > 0) {
    console.warn(
      `[vura] hybrid pages with dynamic params are not SSR'd at runtime — only the literal prerendered path is served (use mode: 'server' for per-request rendering): ${dynamicHybridPages.map(p => p.filePath).join(', ')}`,
    );
  }

  lines.push('  pages: [');
  for (const page of serverPages) {
    const varName = pageVarNames.get(page.filePath)!;
    const layoutModulesStr = page.layouts && page.layouts.length > 0
      ? `[${page.layouts.map(lp => layoutVarNames.get(lp)!).join(', ')}]`
      : '[]';
    // layouts: string paths for inspection/debugging; layoutModules: loaded modules for runtime.
    const layoutsStr = JSON.stringify(page.layouts ?? []);
    lines.push(`    { urlPattern: ${JSON.stringify(page.urlPattern)}, filePath: ${JSON.stringify(page.filePath)}, mode: ${JSON.stringify(page.mode)}, config: ${JSON.stringify(page.config ?? {})}, module: ${varName}, layoutModules: ${layoutModulesStr}, layouts: ${layoutsStr} },`);
  }
  lines.push('  ],');

  // cache — non-secret literals from vura.config; secrets ALWAYS come from env
  // at runtime so they can never be serialized into the build artifact.
  if (cacheConfig?.store === 'redis') {
    throw new Error(
      "[vura] cache.store 'redis' cannot be wired into the generated server entry: " +
      'a redis store needs a live client instance, which is not serializable at build time. ' +
      "Use the programmatic path instead — createVuraCache({ store: 'redis', redisClient }) " +
      "with startVuraServer() in your own server entry. The generated entry supports 'memory' and 'filesystem'.",
    );
  }
  if (cacheConfig?.revalidateSecret || cacheConfig?.cdn?.apiToken) {
    console.warn(
      '[vura] secret values in vura.config cache are ignored in the generated entry — ' +
      'set VURA_REVALIDATE_SECRET / VURA_CDN_API_TOKEN at runtime.',
    );
  }
  lines.push('  cache: {');
  if (cacheConfig?.store) lines.push(`    store: ${JSON.stringify(cacheConfig.store)},`);
  // dir passes through verbatim — a relative dir resolves from the server
  // process cwd (Docker WORKDIR /app → /app/.vura/cache with dist/Dockerfile).
  if (cacheConfig?.dir !== undefined) lines.push(`    dir: ${JSON.stringify(cacheConfig.dir)},`);
  if (cacheConfig?.maxEntries !== undefined) {
    if (cacheConfig.store !== 'filesystem') {
      checkCacheMaxEntries(cacheConfig.maxEntries, 'vura.config cache.maxEntries');
    }
    lines.push(`    maxEntries: ${JSON.stringify(cacheConfig.maxEntries)},`);
  }
  lines.push('    revalidateSecret: process.env.VURA_REVALIDATE_SECRET,');
  if (cacheConfig?.cdn) {
    lines.push('    cdn: {');
    lines.push(`      provider: ${JSON.stringify(cacheConfig.cdn.provider)},`);
    if ('zoneId' in cacheConfig.cdn) lines.push(`      zoneId: ${JSON.stringify(cacheConfig.cdn.zoneId)},`);
    if ('serviceId' in cacheConfig.cdn) lines.push(`      serviceId: ${JSON.stringify(cacheConfig.cdn.serviceId)},`);
    lines.push('      apiToken: process.env.VURA_CDN_API_TOKEN,');
    lines.push('    },');
  }
  lines.push('  },');

  // globalHooks. Read by name from the namespace object: a hooks file may
  // export any subset, and a static `_globalHooksMod.onError` read of a name it
  // does not export is an esbuild warning on every build.
  if (globalHooksFile) {
    lines.push('  globalHooks: _hookLists(_globalHooksMod),');
  } else {
    lines.push('  globalHooks: undefined,');
  }

  // middleware
  if (manifest.middleware) {
    lines.push('  middleware: _middlewareMod,');
  }

  // server actions, keyed by module id
  if (actionModules.length > 0) {
    lines.push('  actions: {');
    for (const mod of actionModules) {
      lines.push(`    ${JSON.stringify(mod.moduleId)}: ${actionVarNames.get(mod.moduleId)!},`);
    }
    lines.push('  },');
  }

  lines.push('  staticDirs: [_publicDir, _staticDir],');
  if (publicVariantsDir !== undefined) {
    lines.push(`  publicVariantsDir: _resolve(_dirname_entry, '..', ${JSON.stringify(publicVariantsDir)}),`);
  }
  lines.push("  shutdownTimeoutMs: parseInt(process.env.VURA_SHUTDOWN_TIMEOUT || process.env.THEN_SHUTDOWN_TIMEOUT || '30000', 10),");
  lines.push('  installSignalHandlers: true,');
  lines.push('});');

  return lines.join('\n');
}

// ─── Server Entry Bundler ───

async function bundleServerEntry(
  thinSourcePath: string,
  outfile: string,
  projectRoot: string,
  collectInputs = false,
): Promise<string[]> {
  const { build: esbuild } = await import('esbuild');
  const res = await esbuild({
    entryPoints: [thinSourcePath],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    outfile,
    metafile: collectInputs,
    // esbuild anchors every path it touches to its working directory, which
    // defaults to the cwd captured when the module was first loaded — not the
    // cwd at call time. buildProject takes projectRoot precisely because the
    // caller need not be sitting in it (the platform build service calls this
    // programmatically), so anchor explicitly.
    absWorkingDir: projectRoot,
    external: NODE_EXTERNALS,
    // No NODE_REQUIRE_BANNER: the project's code arrives already bundled from
    // dist/server, each module with its own, and a second copy here declared
    // the same names twice.
    plugins: [vuraCoreSelfResolvePlugin(), nodeBuiltinsPlugin()],
    nodePaths: [
      join(projectRoot, 'node_modules'),
      join(process.cwd(), 'node_modules'),
    ],
  });
  return collectInputs && res.metafile ? Object.keys(res.metafile.inputs) : [];
}

// ─── Serverless Function Generator ───

/**
 * Generate a self-contained serverless function entry for a single API route.
 * No external dependencies — includes inline req/reply shim.
 *
 * `middleware` wires the sibling middleware.js that build() writes from the
 * project's `src/middleware.ts` (function-build.ts), which runs before the
 * route as it does on the Node server.
 */
export function generateFunctionEntry(route: ApiRoute, projectRoot: string, globalHooksFile?: string | null, security?: SecurityConfig, middleware = false): string {
  const varName = routeToVarName(route);
  return `import * as ${varName} from './route.js';
${globalHooksFile ? "import * as globalHooksMod from './hooks.js';" : 'const globalHooksMod = {};'}${middleware ? "\nimport { withMiddleware } from './middleware.js';" : ''}
${securityHeadersSource(resolveSecurityHeaders(checkSecurityConfig(security, 'vura.config security')))}
const handlers = { ${route.methods.map(m => `${m}: ${varName}.${m}`).join(', ')} };
${PARSE_BODY_SOURCE}
${ROUTE_PARAMS_SOURCE}
const routePattern = compileRoutePattern(${JSON.stringify(route.urlPattern)});
// The platform chose this function, so a path the pattern does not match gets {}.
function routeParams(pathname) {
  const match = matchRoutePath(routePattern.regex, pathname);
  return match ? routeParamsFromMatch(routePattern.paramNames, match) : {};
}
${VALIDATE_REQUEST_SOURCE}

${QUERY_FROM_URL_SOURCE}

${HOOK_HELPERS_SOURCE}

${RUN_API_REQUEST_SOURCE}

// The Node server answers this from its router, before any hook.
const MALFORMED_PATH = { statusCode: 400, body: MALFORMED_URI_BODY };

const globalHooks = normalizeHooks(globalHooksMod);
// The module itself, not \`${varName}.onError\` and friends: a route exports any
// subset, and a bundler warns on a static read of a name it does not export.
const routeHooks = normalizeHooks(${varName}.hooks || ${varName});
const lifecycleHooks = mergeHooks(globalHooks, routeHooks);
const routeSchema = ${varName}.schema;

async function handle(request) {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const handlerFn = handlers[method];

    if (typeof handlerFn !== 'function') {
      return new Response(JSON.stringify({ error: 'Method Not Allowed' }), { status: 405, headers: { 'content-type': 'application/json' } });
    }

    const params = routeParams(url.pathname);
    const body = await parseBody(request);
    const req = request;
    Object.defineProperties(req, {
      params: { value: params || {}, writable: true, configurable: true, enumerable: true },
      query: { value: queryFromUrl(url), writable: true, configurable: true, enumerable: true },
      parsedBody: { value: body, writable: true, configurable: true, enumerable: true },
      body: { get() { return req.parsedBody; }, set(value) { req.parsedBody = value; }, configurable: true },
    });

    const outcome = await runApiRequest(req, handlerFn, lifecycleHooks, routeSchema, params === null ? MALFORMED_PATH : null);
    if (outcome.result instanceof Response) return outcome.result;
    if (outcome.body !== null) return new Response(outcome.body, { status: outcome.statusCode, headers: outcome.headers });
    if (outcome.result && typeof outcome.result === 'object') return new Response(JSON.stringify(outcome.result), { status: outcome.statusCode, headers: outcome.headers });
    return new Response(null, { status: 204 });
}

// Worker-compatible fetch handler (Cloudflare Workers, Deno Deploy, etc.)
export default {
  async fetch(request) {
    return withSecurityHeaders(await ${middleware ? 'withMiddleware(request, handle)' : 'handle(request)'});
  },
};
`;
}

// ─── Task Entry Generator ───

/**
 * Generate the serverless entry SOURCE for a task route. The emitted file is a
 * THIN wiring module (like the server entry): it delegates execution to core's
 * `runTaskOnce` — the single task executor — so the serverless path has the
 * exact same semantics as the hot server: input-schema validation (skipped for
 * cron/synthetic dispatches), framework-owned retries with per-attempt timeout,
 * the platform dispatch header protocol (X-Vura-Task-Id wrapper unwrap,
 * X-Vura-Cron exemption), and the durable-run fields (`runId`, `steps`,
 * `step` on the handler ctx, suspend envelopes). build() esbuild-bundles this
 * source into a self-contained index.js (Workers have no node_modules).
 */
export function generateTaskEntry(route: ApiRoute, projectRoot: string, security?: SecurityConfig): string {
  const varName = routeToVarName(route);
  const timeoutMs = (route.config.timeout as number) || 30000;
  const retries = typeof route.config.retries === 'number' ? route.config.retries : 0;
  const taskName = taskNameFromPattern(route.urlPattern);

  return `import * as ${varName} from './route.js';
import { runTaskOnce, buildTaskEnvelope } from '@celsian/vura-core';

const TASK_NAME = ${JSON.stringify(taskName)};
const MAX_BODY_BYTES = 64 * 1024;
${securityHeadersSource(resolveSecurityHeaders(checkSecurityConfig(security, 'vura.config security')))}

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: withSecurityHeaderRecord({ 'content-type': 'application/json' }) });
}

// Worker-compatible fetch handler for task execution
export default {
  async fetch(request) {
    if (request.method !== 'POST') {
      return json(405, { error: 'Method Not Allowed' });
    }
    if (typeof ${varName}.POST !== 'function') {
      return json(500, { error: 'Task must export a POST handler' });
    }

    // Optional JSON body, size-capped like the hot server's /__tasks path.
    const text = await request.text().catch(() => '');
    if (text.length > MAX_BODY_BYTES) {
      return json(413, { error: 'Request body exceeds ' + MAX_BODY_BYTES + ' bytes' });
    }
    let body = null;
    if (text) {
      try { body = JSON.parse(text); } catch { return json(400, { error: 'Request body must be valid JSON' }); }
    }

    // Platform dispatch header protocol (same as the hot server):
    //   X-Vura-Task-Id → wrapper body { taskId, runId?, input, attempt, steps? };
    //                    the real payload is body.input, not the body itself.
    //   X-Vura-Cron    → synthetic input (cron/manual); skip input validation.
    const isPlatformDispatch = (request.headers.get('x-vura-task-id') ?? '') !== '';
    const isPlatformCron = (request.headers.get('x-vura-cron') ?? '').toLowerCase() === 'true';
    const wrapper = isPlatformDispatch && body && typeof body === 'object' ? body : undefined;
    const rawPayload = isPlatformDispatch ? (wrapper ? wrapper.input : undefined) : body;
    const runId = wrapper && typeof wrapper.runId === 'string' ? wrapper.runId : undefined;
    const steps = wrapper && wrapper.steps && typeof wrapper.steps === 'object' ? wrapper.steps : {};

    const result = await runTaskOnce(
      {
        name: TASK_NAME,
        config: { retries: ${retries}, timeout: ${timeoutMs} },
        handler: ${varName}.POST,
        inputSchema: isPlatformCron ? undefined : Reflect.get(${varName}, 'input'),
      },
      {
        input: rawPayload,
        runId,
        steps,
        // A platform dispatch implies durable suspend/resume; otherwise fall
        // back to env detection (enqueue bindings present = platform).
        hasPlatform: isPlatformDispatch ? true : undefined,
      },
    );

    // Schema rejection is terminal and consumes no attempts — surface the 400
    // body verbatim so the platform records it as a validation failure.
    if (result.validationError) {
      return json(result.validationError.statusCode, result.validationError.body);
    }

    const envelope = buildTaskEnvelope(TASK_NAME, result);
    return json(envelope.ok ? 200 : 500, envelope);
  },
};
`;
}

// ─── Stale output pruning ───

/**
 * Remove everything under `dir` that this build did not write.
 *
 * Callers that build in place prune deleted routes after emitting their new
 * bundles. This keeps the deployment payload from accumulating old files.
 *
 * Empty directories left behind by a removed route are removed too. `fs` is
 * injected so the behaviour can be tested without touching a disk.
 *
 * @returns how many files were removed.
 */
export async function pruneStaleOutputs(
  dir: string,
  keep: Set<string>,
  fs: {
    readdir: (p: string, o: { withFileTypes: true }) => Promise<Array<{ name: string; isDirectory: () => boolean }>>;
    rm: (p: string, o?: { recursive?: boolean; force?: boolean }) => Promise<void>;
  } = { readdir: readdir as never, rm: rm as never },
): Promise<number> {
  let removed = 0;
  let entries: Array<{ name: string; isDirectory: () => boolean }>;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (isMissingDir(err)) return 0; // this build wrote nothing here, so there is nothing to reconcile
    throw err;
  }

  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      removed += await pruneStaleOutputs(full, keep, fs);
      try {
        const rest = await fs.readdir(full, { withFileTypes: true });
        if (rest.length === 0) await fs.rm(full, { recursive: true, force: true });
      } catch (err) {
        // Removed since the walk above read it: nothing is left to prune.
        if (!isMissingDir(err)) throw err;
      }
      continue;
    }
    if (keep.has(full)) continue;
    await fs.rm(full, { force: true });
    removed++;
  }
  return removed;
}

// ─── Build Orchestrator ───

export interface BuildResult {
  serverEntry: string;
  functions: { route: ApiRoute; entryPath: string }[];
  taskEntries: { route: ApiRoute; entryPath: string }[];
  /** The pages, actions and middleware functions written, as listed in the manifest. Empty with none. */
  platformFunctions: FunctionArtifact[];
  manifest: RouteManifest;
}

/** A fresh CLI staging tree only. Never claim Node output exists for this target. */
export async function buildWorkerPages(
  input: RouteManifest, config: VuraConfig, projectRoot: string, outDir: string,
): Promise<Omit<BuildResult, 'serverEntry'> & { serverEntry: null }> {
  const manifest = readNodeManifest(input);
  const fail = () => new Error('--worker-pages-only requires every page to run in one Worker. Use vura build for a full server build.');
  if (config.adapter || config.build?.workerFunctions === false || manifest.middleware ||
      manifest.api.length || manifest.actions?.length || manifest.layouts.length || findGlobalHooksFile(projectRoot) ||
      !manifest.pages.length || serverlessPagesOf(manifest).length !== manifest.pages.length) throw fail();
  const functionsDir = join(outDir, 'functions');
  // Never mix a partial Worker build with a previously emitted Node entry.
  if (existsSync(join(outDir, 'server'))) throw fail();
  await mkdir(functionsDir);
  await writeFile(join(functionsDir, 'package.json'), '{\n  "type": "module"\n}\n');
  const result = await emitPlatformFunctions({
    manifest, projectRoot, outDir, corePackageDir: CORE_PACKAGE_DIR, security: config.security,
    bodyLimit: checkBodyLimit(config.api?.bodyLimit, 'vura.config api.bodyLimit'),
    // Cached function metadata does not verify the emitted bundle. Always
    // validate fresh output when there is no Node fallback.
    strictPages: true,
  });
  const worker = result.functions?.[0];
  const routes = new Set(manifest.pages.map(p => p.urlPattern));
  if (!worker || result.functions?.length !== 1 || worker.kind !== 'pages' || routes.size !== manifest.pages.length ||
      !worker.routes.every(r => routes.delete(r.pattern)) || routes.size) throw fail();
  const bundle = lstatSync(join(functionsDir, 'vura_pages', 'index.js'));
  if (!bundle.isFile() || !bundle.size) throw fail();
  await rm(join(functionsDir, FUNCTION_SOURCES_DIR), { recursive: true, force: true });
  const output = readNodeManifest({ ...manifest, functions: result.functions });
  await writeFile(join(outDir, 'manifest.json'), manifestText(output));
  return { serverEntry: null, functions: [], taskEntries: [], platformFunctions: result.functions, manifest: output };
}

/**
 * Build the Node entry, functions and tasks, reconcile stale files, then run
 * the configured adapter against the final manifest and output tree.
 */
export async function build(
  manifest: RouteManifest,
  config: VuraConfig,
  projectRoot: string,
  outDir = join(projectRoot, 'dist'),
  options: { publicVariantsDir?: string; beforeAdapter?: Promise<unknown>; cache?: BuildCache } = {},
): Promise<BuildResult> {
  // Refuse invalid/unsupported artifacts before mkdir, writes, source bundling,
  // pruning, or adapter dispatch. Validation preserves the full input object.
  manifest = readNodeManifest(manifest);
  const cache = options.cache?.enabled ? options.cache : undefined;
  const serverDir = join(outDir, 'server');
  const functionsDir = join(outDir, 'functions');

  // Ensure output directories
  await mkdir(serverDir, { recursive: true });
  await mkdir(functionsDir, { recursive: true });

  // Every file this build writes under dist/server and dist/functions. What is
  // left over in those trees afterwards belongs to a route or page that has
  // since been deleted, and is swept at the end of this function.
  const serverWritten = new Set<string>();
  const functionsWritten = new Set<string>();

  // Function and task artifacts are ESM .js files. Keep the entire subtree
  // self-describing for Node 20 and tools that do not perform syntax-based
  // module detection.
  await writeFile(join(functionsDir, 'package.json'), JSON.stringify({ type: 'module' }, null, 2) + '\n');
  functionsWritten.add(join(functionsDir, 'package.json'));

  const serverModuleJobs = [
    ...serverApiModuleJobs(manifest, projectRoot, serverDir),
    ...serverPageModuleJobs(manifest, projectRoot, serverDir),
    ...middlewareModuleJobs(manifest, projectRoot, serverDir),
    ...serverActionModuleJobs(manifest, projectRoot, serverDir),
  ];
  const serverModRels = [...new Set(serverModuleJobs.map(j => relative(serverDir, j.outfile).split(sep).join('/')))];
  const serverModKey = cache
    ? hashKey([cache.envKey, 'server-modules', ...serverModuleJobs.map(j => `${j.filePath}->${relative(serverDir, j.outfile)}`)])
    : '';
  const serverModHit = cache && serverModuleJobs.length > 0
    ? await cache.tryRestoreStage<string[] | undefined>('server-modules', serverModKey, serverDir, outDir)
    : null;
  let clients = serverModHit?.meta ?? [];
  if (!serverModHit) {
    const inputs = await bundleRouteModules(serverModuleJobs, projectRoot, 'node', true, true);
    clients = prismaClients(inputs, projectRoot);
    if (cache && serverModuleJobs.length > 0) {
      void cache.saveStage('server-modules', serverModKey, inputs, serverDir, outDir, serverModRels, clients);
    }
  }
  for (const job of serverModuleJobs) serverWritten.add(job.outfile);
  for (const file of await prismaEngines(clients.map(dir => join(projectRoot, dir)))) {
    const beside = join(serverDir, basename(file));
    await copyFile(file, beside);
    serverWritten.add(beside);
  }

  // Generated route/page artifacts use ESM .js output. Make the dist/server
  // subtree self-describing so Node treats those files as modules even when
  // the source project has no package.json or defaults to CommonJS.
  await writeFile(join(serverDir, 'package.json'), JSON.stringify({ type: 'module' }, null, 2) + '\n');
  serverWritten.add(join(serverDir, 'package.json'));

  // 1. Generate server entry (with global hooks detection)
  const globalHooksFile = findGlobalHooksFile(projectRoot);
  if (globalHooksFile) {
    console.log(`  [vura] Global hooks file found: ${globalHooksFile}`);
  }
  const serverEntryCode = generateServerEntry(manifest, projectRoot, globalHooksFile, config.cache, config.api?.bodyLimit, config.security, config.static?.publicCacheControl, options.publicVariantsDir);
  // Write thin source for inspection, then esbuild-bundle it into entry.js
  const thinSourcePath = join(serverDir, 'entry.source.mjs');
  await writeFile(thinSourcePath, serverEntryCode);
  const serverEntryPath = join(serverDir, 'entry.js');
  const serverEntryKey = cache ? hashKey([cache.envKey, 'server-entry', serverEntryCode]) : '';
  const serverEntryHit = cache ? await cache.tryRestoreStage('server-entry', serverEntryKey, serverDir, outDir) : null;
  if (!serverEntryHit) {
    const inputs = await bundleServerEntry(thinSourcePath, serverEntryPath, projectRoot, Boolean(cache));
    if (cache) void cache.saveStage('server-entry', serverEntryKey, inputs, serverDir, outDir, ['entry.js']);
  }
  serverWritten.add(thinSourcePath);
  serverWritten.add(serverEntryPath);

  // 2. Generate function entries for serverless routes and task entries for task routes
  const functions: BuildResult['functions'] = [];
  const serverlessRoutes = manifest.api.filter(r => r.kind === 'serverless');
  const taskEntries: BuildResult['taskEntries'] = [];
  const taskRoutes = manifest.api.filter(r => r.kind === 'task');
  const routeJobs: RouteModuleJob[] = [];
  const taskEntryJobs: Array<{ sourcePath: string; outfile: string }> = [];
  const fnCacheOutputs: string[] = [];
  const staticFnWrites: Array<() => Promise<void>> = [];
  const hookWriteTargets: string[] = [];
  const taskSources: string[] = [];
  // build.workerFunctions: false writes API functions as they were before
  // they ran middleware, and no pages, actions or middleware functions.
  const workerFunctions = config.build?.workerFunctions !== false;
  const apiMiddleware = workerFunctions && Boolean(manifest.middleware);
  const apiFunctions: Array<{ name: string; pattern: string }> = [];
  // Each API route's and task's directory under dist/functions.
  const units = new Map<ApiRoute, string>();

  for (const route of serverlessRoutes) {
    const funcName = route.urlPattern.replace(/[/:*]/g, '_').replace(/^_/, '');
    const funcDir = join(functionsDir, funcName);

    const entryCode = generateFunctionEntry(route, projectRoot, globalHooksFile, config.security, apiMiddleware);
    apiFunctions.push({ name: funcName, pattern: route.urlPattern });
    units.set(route, funcName);
    const entryPath = join(funcDir, 'index.js');
    routeJobs.push({ filePath: route.filePath, outfile: join(funcDir, 'route.js') });
    fnCacheOutputs.push(`${funcName}/route.js`);
    functionsWritten.add(entryPath);
    functionsWritten.add(join(funcDir, 'route.js'));
    if (globalHooksFile) {
      functionsWritten.add(join(funcDir, 'hooks.js'));
      fnCacheOutputs.push(`${funcName}/hooks.js`);
      hookWriteTargets.push(join(funcDir, 'hooks.js'));
    }
    staticFnWrites.push(async () => {
      await mkdir(funcDir, { recursive: true });
      await writeFile(entryPath, entryCode);
    });

    functions.push({ route, entryPath });
  }

  for (const route of taskRoutes) {
    const funcName = 'task_' + route.urlPattern.replace(/[/:*]/g, '_').replace(/^_/, '');
    const funcDir = join(functionsDir, funcName);
    units.set(route, funcName);

    routeJobs.push({ filePath: route.filePath, outfile: join(funcDir, 'route.js') });
    fnCacheOutputs.push(`${funcName}/route.js`, `${funcName}/index.js`);

    // Thin source delegating to core runTaskOnce (written for inspection, like
    // entry.source.mjs), then esbuild-bundled self-contained for Workers.
    const entryCode = generateTaskEntry(route, projectRoot, config.security);
    taskSources.push(entryCode);
    const sourcePath = join(funcDir, 'index.source.mjs');
    const entryPath = join(funcDir, 'index.js');
    taskEntryJobs.push({ sourcePath, outfile: entryPath });
    functionsWritten.add(join(funcDir, 'route.js'));
    functionsWritten.add(sourcePath);
    functionsWritten.add(entryPath);
    staticFnWrites.push(async () => {
      await mkdir(funcDir, { recursive: true });
      await writeFile(sourcePath, entryCode);
    });

    taskEntries.push({ route, entryPath });
  }

  const runWrites = async (tasks: Array<() => Promise<void>>) => {
    if (tasks.length === 0) return;
    let nextWrite = 0;
    await Promise.all(Array.from({ length: Math.min(16, tasks.length) }, async () => {
      while (nextWrite < tasks.length) await tasks[nextWrite++]!();
    }));
  };

  await runWrites(staticFnWrites);

  const fnKey = cache
    ? hashKey([
        cache.envKey,
        // 2: the stage records the built-ins workerd lacks, by output.
        'functions:2',
        globalHooksFile ?? '',
        apiMiddleware ? 'middleware' : '',
        ...serverlessRoutes.map(r => `${r.filePath}->${r.urlPattern}`),
        ...taskRoutes.map(r => `${r.filePath}->${r.urlPattern}`),
        ...taskSources,
      ])
    : '';
  const fnHit = cache && fnCacheOutputs.length > 0
    ? await cache.tryRestoreStage<{ unavailable: Record<string, UnavailableBuiltin[]> }>('functions', fnKey, functionsDir, outDir)
    : null;
  // Built-ins workerd lacks, by output under dist/functions. Cached with the
  // stage, so a cached build places and warns the same as a fresh one.
  let unavailable: Record<string, UnavailableBuiltin[]> = fnHit?.meta?.unavailable ?? {};
  let fnSave: Promise<void> | undefined;

  if (!fnHit) {
    const fnInputs = new Set<string>();
    const found = new Map<string, UnavailableBuiltin[]>();
    if (globalHooksFile && serverlessRoutes.length > 0) {
      const bundledHooksPath = join(functionsDir, '_global-hooks.js');
      for (const inp of await bundleRouteModules([{ filePath: globalHooksFile, outfile: bundledHooksPath }], projectRoot, 'neutral', false, Boolean(cache), found)) {
        fnInputs.add(inp);
      }
      const globalHooksBundle = await readFile(bundledHooksPath);
      await rm(bundledHooksPath, { force: true });
      await runWrites(hookWriteTargets.map(target => () => writeFile(target, globalHooksBundle)));
    }
    for (const inp of await bundleRouteModules(routeJobs, projectRoot, 'neutral', false, Boolean(cache), found)) {
      fnInputs.add(inp);
    }
    unavailable = Object.fromEntries([...found].map(([outfile, uses]) => [relative(functionsDir, outfile).split(sep).join('/'), uses]));
    // route.js must exist before the task entries are bundled (each thin source
    // imports its sibling).
    const fnPrefix = relative(projectRoot, functionsDir).split(sep).join('/') + '/';
    for (const inp of await bundleTaskEntries(taskEntryJobs, projectRoot, Boolean(cache))) {
      const norm = inp.split(sep).join('/');
      if (!norm.startsWith(fnPrefix) && !inp.startsWith(functionsDir + sep)) fnInputs.add(inp);
    }
    if (cache && fnCacheOutputs.length > 0) {
      fnSave = cache.saveStage('functions', fnKey, fnInputs, functionsDir, outDir, [...new Set(fnCacheOutputs)], { unavailable });
    }
  }

  // What needs a built-in workerd lacks runs on dedicated compute, and its
  // function directory is left out (pruned below), when dist/functions is
  // what deploys.
  const offWorkers = placeOffWorkers(manifest, unavailable, globalHooksFile, units, config.adapter?.name ?? null);
  if (offWorkers.skipped.size > 0) {
    manifest = offWorkers.manifest;
    const skippedDirs = [...offWorkers.skipped].map(dir => join(functionsDir, dir) + sep);
    for (const file of functionsWritten) {
      if (skippedDirs.some(dir => file.startsWith(dir))) functionsWritten.delete(file);
    }
    const kept = <T extends { route: ApiRoute }>(list: T[]) => list.filter(item => !offWorkers.skipped.has(units.get(item.route)!));
    functions.splice(0, functions.length, ...kept(functions));
    taskEntries.splice(0, taskEntries.length, ...kept(taskEntries));
    apiFunctions.splice(0, apiFunctions.length, ...apiFunctions.filter(fn => !offWorkers.skipped.has(fn.name)));
  }

  // 3b. Pages, actions and middleware as Worker functions, beside the API
  // ones, and each API function's middleware.js.
  const platform = workerFunctions
    ? await emitPlatformFunctions({
        manifest, projectRoot, outDir, corePackageDir: CORE_PACKAGE_DIR, globalHooksFile, security: config.security,
        bodyLimit: checkBodyLimit(config.api?.bodyLimit, 'vura.config api.bodyLimit'), apiFunctions, cache,
      })
    : { functions: undefined, written: [] };
  for (const file of platform.written) functionsWritten.add(file);
  // The table describes this build's output, so a table on the way in is
  // replaced, never merged. An app with nothing to record keeps its manifest object.
  if (platform.functions !== undefined || manifest.functions !== undefined) {
    const { functions: _previousTable, ...scanned } = manifest;
    manifest = readNodeManifest(platform.functions !== undefined ? { ...scanned, functions: platform.functions } : scanned);
  }

  // 4. Write manifest
  await writeFile(join(outDir, 'manifest.json'), manifestText(manifest));

  // 4b. Reconcile dist/server and dist/functions with what this build emitted.
  // Runs before the adapter so the adapter sees the same tree a fresh build
  // would have produced. See pruneStaleOutputs for why it sweeps rather than
  // wipes first.
  await pruneStaleOutputs(serverDir, serverWritten);
  // The functions stage copies every output into the cache in the
  // background, skipped ones too: let it finish before they are pruned.
  if (offWorkers.skipped.size > 0) await fnSave;
  await pruneStaleOutputs(functionsDir, functionsWritten);

  // 5. Run adapter if configured
  if (config.adapter) {
    if (options.beforeAdapter) await options.beforeAdapter;
    const ctx: AdapterBuildContext = {
      serverEntry: serverEntryPath,
      clientDir: join(outDir, 'client'),
      manifest,
      projectRoot,
      outDir,
      security: config.security,
    };
    await config.adapter.buildEnd(ctx);
  }

  return { serverEntry: serverEntryPath, functions, taskEntries, platformFunctions: platform.functions ?? [], manifest };
}


// What a Node bundle (platform 'node') keeps external besides the built-ins
// esbuild keeps external itself: every `node:` specifier, and `ws`, whose
// optional native add-ons must not be bundled. nodeBuiltinsPlugin adds the two
// built-ins esbuild's list lacks, by exact name. A Worker bundle keeps none of
// these: workerNodeBuiltinsPlugin decides each built-in by exact name, and `ws`
// bundles like any package, as it does in the pages function. As an external
// there it failed the Worker with "Module not found: file:///bundle/ws".
const NODE_EXTERNALS = ['ws', 'node:*'];

/** A query engine of Prisma 4 to 6: a native file beside the client it is for. */
const PRISMA_ENGINE = /^(?:lib)?query[-_]engine-/;

/**
 * The folders of the Prisma clients in a bundle that have an engine, relative
 * to the project: `index.js` is the generator prisma-client-js, `client.ts` is
 * prisma-client.
 */
function prismaClients(inputs: string[], projectRoot: string): string[] {
  const dirs = new Set(inputs.filter(input => /\/(?:index\.js|client\.[cm]?ts)$/.test(input)).map(input => dirname(input)));
  return [...dirs].filter(dir => {
    const full = join(projectRoot, dir);
    return existsSync(full) && readdirSync(full).some(name => PRISMA_ENGINE.test(name));
  });
}

/**
 * The engines of those clients, with the schema prisma-client-js knows its
 * folder by. Bundled, a client looks beside the bundle, then in the folder it
 * was generated into, seen from where the server starts. dist alone has no
 * such folder, nor has an upload that lays node_modules out in another way
 * than pnpm.
 */
async function prismaEngines(clients: string[]): Promise<string[]> {
  return (await Promise.all(clients.map(async dir => (await readdir(dir))
    .filter(name => name === 'schema.prisma' || PRISMA_ENGINE.test(name)).map(name => join(dir, name))))).flat();
}

/** A built-in workerd lacks, and the file importing it, relative to the project root. */
interface UnavailableBuiltin {
  specifier: string;
  importer: string;
}

/**
 * The built-ins plugin for the Worker bundles under `dist/functions/`, and a
 * metafile reader that records, in `found`, each output holding a built-in
 * workerd lacks. Such a built-in throws when the function starts rather than
 * failing the build. build() then places the route on dedicated compute and
 * leaves its function out (placeOffWorkers), so the throw is only a backstop.
 */
function workerBuiltins(projectRoot: string, found?: Map<string, UnavailableBuiltin[]>) {
  const imports = new Map<string, UnavailableBuiltin>();
  const plugin = workerNodeBuiltinsPlugin({
    onUnavailable: (specifier, importer) => {
      const use = { specifier, importer: relative(projectRoot, importer).split(sep).join('/') };
      imports.set(`${use.specifier} ${use.importer}`, use);
    },
  });
  const onOutput = (outfile: string, inputs: string[]) => {
    const held = new Set(inputs.filter(input => input.startsWith(`${UNAVAILABLE}:`)).map(input => input.slice(UNAVAILABLE.length + 1)));
    if (!found || held.size === 0) return;
    const inOutput = new Set(inputs);
    const uses = [...imports.values()].filter(use => held.has(use.specifier) && inOutput.has(use.importer));
    found.set(outfile, uses.length > 0 ? uses : [...held].map(specifier => ({ specifier, importer: '' })));
  };
  return { plugin, onOutput };
}

const describeUses = (uses: UnavailableBuiltin[]) => [...new Set(uses.map(use => use.specifier))].sort()
  .map(specifier => {
    const importers = [...new Set(uses.filter(use => use.specifier === specifier && use.importer).map(use => use.importer))].sort();
    return importers.length > 0 ? `${specifier} (${importers.join(', ')})` : specifier;
  }).join(', ');

/**
 * Places on dedicated compute each API route and task whose Worker function
 * needs a built-in workerd lacks (`unavailable`, by output under
 * `dist/functions/`), rather than ship a function that throws when it starts:
 * Cloudflare runs a Worker's top level at upload and rejects one that throws.
 * An API route becomes `kind: 'hot'`, a task keeps `kind: 'task'`, and both
 * get `compute.class: 'dedicated'`, as if the source had asked for it. A
 * hooks file that needs one moves every serverless API route, since the
 * hooks run before each. The Node server serves them all, as before.
 *
 * Only when `dist/functions` is what deploys: no adapter, or the Vura
 * adapter. Another adapter builds its own output from the manifest (Lambda
 * bundles each route from source for Node, and skips a hot route), so there
 * the manifest stays as it is and the warning says the functions throw.
 *
 * Returns the manifest and the function directories to leave out, and prints
 * one warning. Never fails the build.
 */
function placeOffWorkers(
  manifest: RouteManifest,
  unavailable: Record<string, UnavailableBuiltin[]>,
  globalHooksFile: string | null,
  units: ReadonlyMap<ApiRoute, string>,
  /** The configured adapter's name, or null. */
  adapter: string | null,
): { manifest: RouteManifest; skipped: Set<string> } {
  const hooksUses = unavailable['_global-hooks.js'] ?? [];
  const moved = new Map<ApiRoute, UnavailableBuiltin[]>();
  for (const [route, dir] of units) {
    const uses = unavailable[`${dir}/route.js`] ?? [];
    if (uses.length > 0 || (hooksUses.length > 0 && route.kind === 'serverless')) moved.set(route, uses);
  }
  if (moved.size === 0) return { manifest, skipped: new Set() };
  const place = adapter === null || adapter === 'vura';

  const notes: string[] = [];
  if (hooksUses.length > 0) {
    const api = [...moved.keys()].filter(route => route.kind === 'serverless').map(route => route.urlPattern);
    notes.push(`The hooks file ${globalHooksFile} needs ${describeUses(hooksUses)}, which workerd does not provide under nodejs_compat. ` +
      `The hooks run before every API route, so ${place
        ? 'every API route runs on dedicated compute instead of as a Worker function'
        : 'every API function in dist/functions throws when it starts'}: ${api.join(', ')}.`);
  }
  const own = [...moved].filter(([route, uses]) => uses.length > 0 && (hooksUses.length === 0 || route.kind === 'task'))
    .sort(([a], [b]) => a.urlPattern.localeCompare(b.urlPattern));
  if (own.length > 0) {
    const one = own.length === 1;
    notes.push(`${one ? 'This needs' : 'These need'} something workerd does not provide under nodejs_compat, so ${place
      ? `${one ? 'it runs' : 'they run'} on dedicated compute instead of as ${one ? 'a Worker function' : 'Worker functions'}`
      : `${one ? 'its Worker function' : 'their Worker functions'} in dist/functions ${one ? 'throws when it starts' : 'throw when they start'}`}: ` +
      own.map(([route, uses]) => `${route.kind === 'task' ? 'task ' : ''}${route.urlPattern} needs ${describeUses(uses)}`).join('; ') + '.');
  }
  const them = moved.size === 1 ? 'it' : 'them';
  const served = place
    ? `The Node server serves ${them}.`
    : `The ${adapter?.replace(/^adapter-/, '')} adapter gets ${them} as before, and the Node server serves ${them}.`;
  console.warn(`[vura] ${notes.join(' ')} ${served}`);
  if (!place) return { manifest, skipped: new Set() };

  // What the compiler writes for `compute: { class: 'dedicated' }`. A
  // Function's memory and CPU are not a dedicated size, so they go.
  const api = manifest.api.map(route => moved.has(route)
    ? { ...route, ...(route.kind === 'task' ? {} : { kind: 'hot' as const }), config: { ...route.config, compute: { class: 'dedicated' } } }
    : route);
  const declared = (manifest as { requiredFeatures?: unknown }).requiredFeatures;
  const features = Array.isArray(declared) && !declared.includes('dedicated-compute')
    ? { requiredFeatures: [...declared, 'dedicated-compute'] }
    : {};
  return {
    manifest: readNodeManifest({ ...manifest, api, ...features }),
    skipped: new Set([...moved.keys()].map(route => units.get(route)!)),
  };
}

interface RouteModuleJob {
  /** Source path relative to the project root. */
  filePath: string;
  /** Absolute output path. */
  outfile: string;
}

/**
 * The common directory of a set of absolute paths, for esbuild's `outdir`.
 */
function commonDir(paths: string[]): string {
  let dir = dirname(paths[0]);
  while (!paths.every(p => p.startsWith(dir + sep))) {
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dir;
}

/**
 * Run one esbuild call per output extension for a set of entry points that
 * share options. esbuild names each output `<outdir>/<out><outExtension>`, and
 * `outExtension` is per call, so a project with an `.mts` API module (emitted
 * as `.mjs`) gets a second call; everything else is one.
 *
 * No `splitting`: every entry point is bundled on its own and written as a
 * self-contained file, byte for byte what a call per entry produced.
 */
async function buildEntries(
  entries: Array<{ in: string; outfile: string }>,
  options: Record<string, unknown>,
  collectInputs = false,
  /** Called with each output's absolute path and the inputs bundled into it. */
  onOutput?: (outfile: string, inputs: string[]) => void,
): Promise<string[]> {
  if (entries.length === 0) return [];
  // A later entry for the same output path replaced the earlier one when each
  // was its own call; keep that rather than letting esbuild refuse the build.
  const byOutfile = new Map<string, string>();
  for (const entry of entries) {
    byOutfile.delete(entry.outfile);
    byOutfile.set(entry.outfile, entry.in);
  }
  const byExtension = new Map<string, Array<{ in: string; outfile: string }>>();
  for (const [outfile, input] of byOutfile) {
    const ext = extname(outfile);
    const group = byExtension.get(ext) ?? [];
    group.push({ in: input, outfile });
    byExtension.set(ext, group);
  }

  const { build: esbuild } = await import('esbuild');
  const inputs: string[] = [];
  for (const [ext, group] of byExtension) {
    const outdir = commonDir(group.map(e => e.outfile));
    const res = await esbuild({
      ...options,
      metafile: collectInputs || onOutput !== undefined,
      entryPoints: group.map(e => ({ in: e.in, out: relative(outdir, e.outfile).slice(0, -ext.length) })),
      outdir,
      outExtension: { '.js': ext },
    });
    if (collectInputs && res.metafile) inputs.push(...Object.keys(res.metafile.inputs));
    if (onOutput && res.metafile) {
      for (const [out, meta] of Object.entries(res.metafile.outputs)) {
        onOutput(resolve(options.absWorkingDir as string, out), Object.keys(meta.inputs));
      }
    }
  }
  return inputs;
}

async function bundleRouteModules(
  jobs: RouteModuleJob[],
  projectRoot: string,
  platform: 'node' | 'neutral' = 'node',
  /** When true, what-framework is kept external (caller bundles it). Default: false. */
  keepWhatFwExternal = false,
  collectInputs = false,
  /** Worker bundles: filled with each output that holds a built-in workerd lacks. */
  unavailable?: Map<string, UnavailableBuiltin[]>,
): Promise<string[]> {
  const entries = jobs.map(job => {
    const absPath = join(projectRoot, job.filePath);
    if (!existsSync(absPath)) {
      throw new Error(`Route source not found for ${job.filePath}: ${absPath}`);
    }
    return { in: absPath, outfile: job.outfile };
  });
  const worker = platform === 'neutral' ? workerBuiltins(projectRoot, unavailable) : null;
  const externalList = worker ? [] : [...(keepWhatFwExternal ? ['what-framework', 'what-framework/*'] : []), ...NODE_EXTERNALS];
  return buildEntries(entries, {
    bundle: true,
    format: 'esm',
    target: 'es2022',
    platform,
    jsx: 'automatic',
    jsxImportSource: '@celsian/vura-core',
    absWorkingDir: projectRoot,
    nodePaths: [join(projectRoot, 'node_modules'), join(process.cwd(), 'node_modules')],
    plugins: [vuraCoreSelfResolvePlugin(), worker ? worker.plugin : nodeBuiltinsPlugin()],
    external: externalList,
    // A Worker has `process` under nodejs_compat, and a `process` shim here
    // collided with a dependency's `import process from 'node:process'`.
    ...(worker ? { conditions: [...WORKER_CONDITIONS], mainFields: [...WORKER_MAIN_FIELDS] } : { banner: { js: NODE_REQUIRE_BANNER } }),
  }, collectInputs, worker?.onOutput);
}

/**
 * Bundle generated task-entry thin sources into self-contained Workers
 * modules. Neutral platform, `./route.js` inlined from the already-bundled
 * sibling, core runtime inlined via the self-resolve shim, and the built-ins
 * and `process` workerd provides under nodejs_compat (core's enqueue/steps
 * read process.env for platform detection), as in the route bundles.
 */
async function bundleTaskEntries(
  jobs: Array<{ sourcePath: string; outfile: string }>,
  projectRoot: string,
  collectInputs = false,
): Promise<string[]> {
  // Each route.js is already bundled, so build() reads what workerd lacks there.
  const worker = workerBuiltins(projectRoot);
  return buildEntries(jobs.map(job => ({ in: job.sourcePath, outfile: job.outfile })), {
    bundle: true,
    format: 'esm',
    target: 'es2022',
    platform: 'neutral',
    absWorkingDir: projectRoot,
    nodePaths: [join(projectRoot, 'node_modules'), join(process.cwd(), 'node_modules')],
    plugins: [vuraCoreSelfResolvePlugin(), worker.plugin],
    conditions: [...WORKER_CONDITIONS],
    mainFields: [...WORKER_MAIN_FIELDS],
  }, collectInputs);
}

/** API modules, plus the optional global hooks file, under dist/server/api. */
function serverApiModuleJobs(manifest: RouteManifest, projectRoot: string, serverDir: string): RouteModuleJob[] {
  if (manifest.api.length === 0) return [];
  const apiOutDir = join(serverDir, 'api');
  const modulePaths = new Set(manifest.api.map(route => route.filePath));
  const globalHooksFile = findGlobalHooksFile(projectRoot);
  if (globalHooksFile) modulePaths.add(globalHooksFile);

  const jobs: RouteModuleJob[] = [];
  for (const filePath of modulePaths) {
    // Hooks file may not exist (it's optional); route files must exist.
    if (!existsSync(join(projectRoot, filePath)) && GLOBAL_HOOKS_FILENAMES.includes(filePath)) continue;
    const relativeApiPath = filePath.replace(/^src\/api\//, '').replace(/^src\//, '');
    const outFile = relativeApiPath.replace(/\.([mc])?tsx?$/, '.$1js');
    jobs.push({ filePath, outfile: join(apiOutDir, outFile) });
  }
  return jobs;
}

/** `src/middleware.ts` to `dist/server/middleware.js`. */
function middlewareModuleJobs(manifest: RouteManifest, projectRoot: string, serverDir: string): RouteModuleJob[] {
  if (!manifest.middleware || !existsSync(join(projectRoot, manifest.middleware))) return [];
  return [{ filePath: manifest.middleware, outfile: join(serverDir, 'middleware.js') }];
}

/** Every `src/actions/*` module to `dist/server/actions/`. */
function serverActionModuleJobs(manifest: RouteManifest, projectRoot: string, serverDir: string): RouteModuleJob[] {
  const actionsOutDir = join(serverDir, 'actions');
  return (manifest.actions ?? [])
    .filter(mod => existsSync(join(projectRoot, mod.filePath)))
    .map(mod => ({
      filePath: mod.filePath,
      outfile: join(actionsOutDir, mod.filePath.replace(/^src\/actions\//, '').replace(/\.([mc])?[tj]sx?$/, '.js')),
    }));
}

/** Server and hybrid pages and every layout above them, under dist/server/pages. */
function serverPageModuleJobs(manifest: RouteManifest, projectRoot: string, serverDir: string): RouteModuleJob[] {
  const serverPages = manifest.pages.filter(p => p.mode === 'server' || p.mode === 'hybrid');
  const layoutPaths = new Set<string>();
  for (const page of serverPages) {
    if (page.layouts) {
      for (const lp of page.layouts) layoutPaths.add(lp);
    }
  }

  const pageOutDir = join(serverDir, 'pages');
  return [...serverPages.map(p => p.filePath), ...layoutPaths]
    .filter(filePath => existsSync(join(projectRoot, filePath)))
    .map(filePath => ({
      filePath,
      outfile: join(pageOutDir, filePath.replace(/^src\/pages\//, '').replace(/\.([mc])?tsx?$/, '.$1js')),
    }));
}

// ─── Helpers ───

const _usedVarNames = new Set<string>();

function routeToVarName(route: ApiRoute): string {
  let name = 'route_' + route.urlPattern
    .replace(/^\//, '')
    .replace(/[/:*\-]/g, '_')
    .replace(/_+/g, '_');
  const base = name;
  let i = 2;
  while (_usedVarNames.has(name)) { name = `${base}_${i++}`; }
  _usedVarNames.add(name);
  return name;
}

function pageToVarName(page: PageRoute): string {
  let name = 'page_' + (page.urlPattern === '/' ? 'index' : page.urlPattern
    .replace(/^\//, '')
    .replace(/[/:*\-]/g, '_')
    .replace(/_+/g, '_'));
  const base = name;
  let i = 2;
  while (_usedVarNames.has(name)) { name = `${base}_${i++}`; }
  _usedVarNames.add(name);
  return name;
}

function layoutToVarName(filePath: string): string {
  let name = 'layout_' + filePath
    .replace(/^src\/pages\//, '')
    .replace(/\.[^.]+$/, '')
    .replace(/[/:*\-]/g, '_')
    .replace(/_+/g, '_');
  if (name === 'layout_' || name === 'layout__layout') name = 'layout_root';
  const base = name;
  let i = 2;
  while (_usedVarNames.has(name)) { name = `${base}_${i++}`; }
  _usedVarNames.add(name);
  return name;
}
