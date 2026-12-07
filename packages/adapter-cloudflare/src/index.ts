/**
 * @celsian/vura-adapter-cloudflare
 *
 * Adapts Vura build output for Cloudflare Workers deployment.
 *
 * Because Cloudflare Workers natively use the Web Standard Request/Response API
 * (the same as CelsianJS), this adapter is thin — it mainly generates:
 *   1. wrangler.toml configuration
 *   2. Worker entry files that wire routes to a CelsianJS app
 *
 * Supports multiple worker groups, KV namespaces, D1 databases, and R2 buckets.
 */

import type { PluginBuild } from 'esbuild';
import { writeFile, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  vuraCoreRuntimeShimContents,
  serverlessRevalidateStubs,
  pruneStaleOutputs,
  GLOBAL_HOOKS_FILENAMES,
  serverPagesOf,
  pageDegradations,
  generatePagesModuleSource,
  bundlePagesModule,
  collectPageAssets,
  copyPageAssets,
  writeAssetSecurityHeaders,
  resolveSecurityHeaders,
  checkSecurityConfig,
  withSecurityHeaders,
  securityHeadersSource,
  ON_RESPONSE_RUNNER_SOURCE,
} from '@celsian/vura-core';
import type { ThenAdapter, AdapterBuildContext, SecurityConfig } from '@celsian/vura-core';
import type { RouteManifest, ApiRoute, PageRoute } from '@celsian/vura-core';


const require = createRequire(import.meta.url);

function resolveCorePackageDir(): string {
  try {
    return dirname(require.resolve('@celsian/vura-core'));
  } catch {
    const localCore = join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', '@celsian', 'vura-core');
    return join(localCore, existsSync(join(localCore, 'src')) ? 'src' : 'dist');
  }
}

const CORE_PACKAGE_DIR = resolveCorePackageDir();

function coreModuleExt(moduleName: string): string {
  return existsSync(join(CORE_PACKAGE_DIR, `${moduleName}.ts`)) ? 'ts' : 'js';
}

function vuraCoreRuntimeShimPlugin() {
  return {
    name: 'vura-core-runtime-shim',
    setup(build: PluginBuild) {
      build.onResolve({ filter: /^@celsian\/vura-core\/(jsx-runtime|jsx-dev-runtime)$/ }, () => ({
        path: join(CORE_PACKAGE_DIR, `jsx-runtime.${coreModuleExt('jsx-runtime')}`),
      }));
      build.onResolve({ filter: /^@celsian\/vura-core$/ }, () => ({
        path: '@celsian/vura-core',
        namespace: 'vura-core-runtime-shim',
      }));
      build.onLoad({ filter: /.*/, namespace: 'vura-core-runtime-shim' }, () => ({
        loader: 'js',
        resolveDir: CORE_PACKAGE_DIR,
        contents: vuraCoreRuntimeShimContents({
          packageDir: CORE_PACKAGE_DIR,
          // Workers bundles carry no Node server runtime.
          includeServerRuntime: false,
          extra: serverlessRevalidateStubs('Workers'),
        }),
      }));
    },
  };
}

// ─── Types ───

export interface KVBinding {
  /** Binding name accessible in env */
  binding: string;
  /** KV namespace ID */
  id: string;
  /** Optional preview ID for local dev */
  preview_id?: string;
}

export interface D1Binding {
  /** Binding name accessible in env */
  binding: string;
  /** D1 database name */
  database_name: string;
  /** D1 database ID */
  database_id: string;
}

export interface R2Binding {
  /** Binding name accessible in env */
  binding: string;
  /** R2 bucket name */
  bucket_name: string;
}

export interface WorkerRoute {
  /** URL pattern, e.g. "example.com/api/*" */
  pattern: string;
  /** Optional zone name */
  zone_name?: string;
}

export interface CloudflareAdapterOptions {
  /** Worker name (used in wrangler.toml) */
  name: string;
  /** Compatibility date for the Workers runtime (default: today's date) */
  compatibilityDate?: string;
  /** Route patterns to attach the worker to */
  routes?: WorkerRoute[];
  /** KV namespace bindings */
  kv?: KVBinding[];
  /** D1 database bindings */
  d1?: D1Binding[];
  /** R2 bucket bindings */
  r2?: R2Binding[];
  /** Optional: group routes into separate workers by config key */
  workerGroup?: string;
}

// ─── Wrangler TOML Generator ───

/**
 * Generate a wrangler.toml configuration string from adapter options and routes.
 */
export function generateWranglerToml(
  options: CloudflareAdapterOptions,
  routes: ApiRoute[],
  taskRoutes: ApiRoute[] = [],
  /** Relative path to the emitted static-asset directory, when the app has one. */
  assetsDir?: string | null,
): string {
  const lines: string[] = [];

  lines.push(`name = "${options.name}"`);
  lines.push(`main = "entry.js"`);
  lines.push(
    `compatibility_date = "${options.compatibilityDate ?? toDateString(new Date())}"`,
  );
  lines.push('');

  // Workers Static Assets. Chosen over KV and over inlining because it is the
  // only one of the three that needs no second deploy command and no size
  // budget: `wrangler deploy` uploads this directory with the Worker, the edge
  // serves a matching path without invoking the Worker at all, and anything
  // unmatched falls through to `main`. KV would need a namespace, an id in this
  // file and an upload step; inlining would put every prerendered page and
  // client bundle inside the 3 MB script limit.
  //
  // `html_handling` is pinned rather than left at its default. The default,
  // auto-trailing-slash, makes `/about/index.html` canonical at `/about/` and
  // answers `/about` with a 307 — while the Node server this build also emits
  // answers `/about` with the page. One build should not produce two different
  // URLs for one page depending on where it is deployed, and the Node
  // behaviour is the reference. drop-trailing-slash serves `/about` and
  // redirects `/about/` to it.
  //
  // `not_found_handling = "none"` is the default and is written out because it
  // is load-bearing: it is what lets an unmatched path reach the Worker, which
  // is where server-mode pages and every API route live.
  if (assetsDir) {
    lines.push('# Prerendered pages, client bundles and public/ files.');
    lines.push('[assets]');
    lines.push(`directory = "${assetsDir}"`);
    lines.push('binding = "ASSETS"');
    lines.push('html_handling = "drop-trailing-slash"');
    lines.push('not_found_handling = "none"');
    lines.push('');
  }

  // Route patterns
  if (options.routes && options.routes.length > 0) {
    lines.push('# Routes');
    for (const route of options.routes) {
      lines.push('[[routes]]');
      lines.push(`pattern = "${route.pattern}"`);
      if (route.zone_name) {
        lines.push(`zone_name = "${route.zone_name}"`);
      }
      lines.push('');
    }
  }

  // KV bindings
  if (options.kv && options.kv.length > 0) {
    lines.push('# KV Namespaces');
    for (const kv of options.kv) {
      lines.push('[[kv_namespaces]]');
      lines.push(`binding = "${kv.binding}"`);
      lines.push(`id = "${kv.id}"`);
      if (kv.preview_id) {
        lines.push(`preview_id = "${kv.preview_id}"`);
      }
      lines.push('');
    }
  }

  // D1 bindings
  if (options.d1 && options.d1.length > 0) {
    lines.push('# D1 Databases');
    for (const d1 of options.d1) {
      lines.push('[[d1_databases]]');
      lines.push(`binding = "${d1.binding}"`);
      lines.push(`database_name = "${d1.database_name}"`);
      lines.push(`database_id = "${d1.database_id}"`);
      lines.push('');
    }
  }

  // R2 bindings
  if (options.r2 && options.r2.length > 0) {
    lines.push('# R2 Buckets');
    for (const r2 of options.r2) {
      lines.push('[[r2_buckets]]');
      lines.push(`binding = "${r2.binding}"`);
      lines.push(`bucket_name = "${r2.bucket_name}"`);
      lines.push('');
    }
  }

  // Cron triggers from task routes
  const cronTasks = taskRoutes.filter(r => r.config.schedule);
  if (cronTasks.length > 0) {
    lines.push('# Cron Triggers');
    lines.push('[triggers]');
    lines.push(`crons = [${cronTasks.map(r => `"${r.config.schedule}"`).join(', ')}]`);
    lines.push('');
  }

  return lines.join('\n');
}

// ─── Worker Entry Generator ───

/**
 * Generate a self-contained Worker entry file that routes requests
 * to the appropriate handler using @celsian/vura-core's req/reply pattern.
 * No CelsianJS dependency required — works standalone.
 *
 * `globalHooksFile` is the project's conventional hooks file (src/api/_hooks.ts
 * or src/hooks.ts) when it exists. buildEnd bundles it next to this entry as
 * hooks.js; the entry imports it and merges its hooks ahead of each route's
 * own, which is the order the hot server and the generated dist/functions/
 * entry both use. Passing null emits an empty stand-in so no import is left
 * dangling.
 *
 * `hasServerPages` wires the sibling pages.js this adapter emits for
 * `mode: 'server'` pages. Static, client and hybrid pages never reach this
 * entry: they are files, and Workers Static Assets answers them before the
 * Worker runs.
 */
export function generateWorkerEntry(
  routes: ApiRoute[],
  projectRoot: string,
  workerDir: string,
  taskRoutes: ApiRoute[] = [],
  globalHooksFile?: string | null,
  /** True when buildEnd emitted a pages.js beside this entry. */
  hasServerPages = false,
  /**
   * True when this Worker has a site surface: a page of any mode, or a file
   * under dist/static or dist/public. It decides the 404 shape, not routing.
   */
  hasPages = false,
  /** vura.config `security`: the default response headers. */
  security?: SecurityConfig,
): string {
  const imports: string[] = [];
  const routeTable: string[] = [];
  const moduleNames = routeModuleFileNames([...routes, ...taskRoutes]);

  for (const [index, route] of routes.entries()) {
    const varName = `${routeToVarName(route)}_http_${index}`;
    const importPath = `./routes/${moduleNames.get(route)}`;
    imports.push(`import * as ${varName} from '${importPath}';`);

    routeTable.push(`  { pattern: '${route.urlPattern}', methods: [${route.methods.map(m => `'${m}'`).join(', ')}], handlers: ${varName} },`);
  }

  // Import task route handlers
  const taskImports: string[] = [];
  const taskTable: string[] = [];
  for (const [index, route] of taskRoutes.entries()) {
    const varName = `${routeToVarName(route)}_task_${index}`;
    const importPath = `./routes/${moduleNames.get(route)}`;
    taskImports.push(`import * as ${varName} from '${importPath}';`);
    const taskName = route.urlPattern.replace(/^\/api\//, '').replace(/\//g, '.');
    const schedule = route.config.schedule ? `'${route.config.schedule}'` : 'null';
    taskTable.push(`  { name: '${taskName}', handler: ${varName}.POST, schedule: ${schedule} },`);
  }

  const allImports = [...imports, ...taskImports].join('\n');
  const hooksImport = globalHooksFile
    ? "import * as globalHooksMod from './hooks.js';"
    : 'const globalHooksMod = {};';
  const pagesImport = hasServerPages
    ? "import { matchesPage, handlePage } from './pages.js';"
    : 'const matchesPage = () => false;\nconst handlePage = null;';
  // The Node server splits its 404 by prefix — `/api/` and `/__vura/` go to the
  // API app, everything else to the page renderer — so a mistyped API path
  // answers in JSON and a mistyped page path answers with the 404 page. The
  // split applies once the deployment has a site surface at all. A Worker with
  // nothing but API routes keeps the JSON 404 it has always returned, because
  // changing an API-only deployment's error shape buys nothing.
  const notFoundBody = hasPages
    ? `if (!url.pathname.startsWith('/api/') && !url.pathname.startsWith('/__vura/')) {
        return new Response(NOT_FOUND_HTML, { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
      `
    : '';

  return `${allImports}
${hooksImport}
${pagesImport}
${securityHeadersSource(resolveSecurityHeaders(security))}

const routes = [
${routeTable.join('\n')}
];

function matchRoute(pathname, method) {
  for (const route of routes) {
    if (!route.methods.includes(method)) continue;
    const paramNames = [];
    let regexStr = '';
    let i = 0;
    while (i < route.pattern.length) {
      if (route.pattern[i] === ':' && i > 0 && route.pattern[i-1] === '/') {
        let name = ''; i++;
        while (i < route.pattern.length && /[a-zA-Z0-9_]/.test(route.pattern[i])) { name += route.pattern[i]; i++; }
        paramNames.push(name); regexStr += '([^/]+)';
      } else if (route.pattern[i] === '*') {
        let name = ''; i++;
        while (i < route.pattern.length && /[a-zA-Z0-9_]/.test(route.pattern[i])) { name += route.pattern[i]; i++; }
        paramNames.push(name || '*'); regexStr += '(.*)';
      } else {
        const ch = route.pattern[i];
        if ('.+?^\${}()|[]\\\\'.includes(ch)) regexStr += '\\\\' + ch;
        else regexStr += ch;
        i++;
      }
    }
    const match = pathname.match(new RegExp('^' + regexStr + '\$'));
    if (match) {
      const params = {};
      paramNames.forEach((name, idx) => { try { params[name] = decodeURIComponent(match[idx + 1]); } catch { params[name] = match[idx + 1]; } });
      return { route, params };
    }
  }
  return null;
}

// Byte-identical to what-fw's own unmatched-route 404, which is what the Node
// server returns for a path that is not an API route and not a page.
const NOT_FOUND_HTML = '<!DOCTYPE html><html><body><h1>404 \u2014 Not Found</h1></body></html>';

function parseBody(request) {
  const ct = request.headers.get('content-type') || '';
  if (!request.body) return Promise.resolve(null);
  if (ct.includes('application/json')) return request.json().catch(() => null);
  if (ct.includes('application/x-www-form-urlencoded')) return request.text().then(t => Object.fromEntries(new URLSearchParams(t)));
  return request.text();
}

// The hot server and core's dist/functions/ entry both hand a hook a request
// whose headers answer .get(); these two adapters hand it a plain lowercased
// object, so the auth snippet the hooks reference prints —
// req.headers.get('authorization') — threw here. A hooks file is written once
// and deployed to every target, so the accessor is added rather than the object
// replaced: .get/.has are non-enumerable, so Object.keys, spread and
// JSON.stringify over req.headers are unchanged and existing
// req.headers['x-thing'] reads keep working.
function withHeaderAccessors(headers) {
  const read = (name) => {
    const value = headers[String(name).toLowerCase()];
    return value === undefined ? null : value;
  };
  Object.defineProperties(headers, {
    get: { value: read, writable: true, configurable: true, enumerable: false },
    has: { value: (name) => read(name) !== null, writable: true, configurable: true, enumerable: false },
  });
  return headers;
}

function normalizeHooks(hooks) {
  if (!hooks) return undefined;
  return {
    onRequest: hooks.onRequest ? (Array.isArray(hooks.onRequest) ? hooks.onRequest : [hooks.onRequest]) : undefined,
    onError: hooks.onError ? (Array.isArray(hooks.onError) ? hooks.onError : [hooks.onError]) : undefined,
    onResponse: hooks.onResponse ? (Array.isArray(hooks.onResponse) ? hooks.onResponse : [hooks.onResponse]) : undefined,
  };
}

function validationIssues(target, error) {
  const issues = (error && Array.isArray(error.issues)) ? error.issues : [{ path: [], message: error?.message || 'Invalid value' }];
  return { target, issues: issues.map(i => ({ path: Array.isArray(i.path) ? i.path.join('.') : String(i.path || ''), message: i.message || 'Invalid value', ...(i.code ? { code: i.code } : {}) })) };
}

function validateRequest(req, schema) {
  const errors = [];
  if (schema.body) {
    const r = schema.body.safeParse(req.parsedBody);
    if (!r.success) errors.push(validationIssues('body', r.error));
    else { req.parsedBody = r.data; req.body = r.data; }
  }
  if (schema.query) {
    const r = schema.query.safeParse(req.query);
    if (!r.success) errors.push(validationIssues('query', r.error));
    // Match the celsian runtime: the validated+coerced output replaces
    // req.query, so reading it never hands back input that skipped the schema.
    // req.parsedQuery is the explicitly-typed alias.
    else { req.parsedQuery = r.data; req.query = r.data; }
  }
  if (schema.params) {
    const r = schema.params.safeParse(req.params);
    if (!r.success) errors.push(validationIssues('params', r.error));
    else req.params = r.data;
  }
  if (errors.length > 0) {
    const issueCount = errors.reduce((acc, e) => acc + e.issues.length, 0);
    const message = 'Validation failed: ' + issueCount + ' issue' + (issueCount > 1 ? 's' : '') + ' in ' + errors.map(e => e.target).join(', ');
    return { statusCode: 400, body: { error: message, code: 'VALIDATION_ERROR', details: errors } };
  }
  req.validated = { body: req.parsedBody, query: schema.query ? req.parsedQuery : req.query, params: req.params };
  return null;
}

// Global hooks run before the route's own, in each phase. Same merge the
// generated dist/functions/ entry does: an app-wide auth or audit hook has to
// see a request before anything a single route registered.
function mergeHooks(globalHooks, routeHooks) {
  const merged = (name) => [...(globalHooks?.[name] || []), ...(routeHooks?.[name] || [])];
  return { onRequest: merged('onRequest'), onError: merged('onError'), onResponse: merged('onResponse') };
}

async function runHooks(hooks, ...args) {
  if (!hooks) return;
  for (const hook of hooks) await hook(...args);
}

${ON_RESPONSE_RUNNER_SOURCE}

async function runOnError(err, req, reply, lifecycleHooks) {
  if (!lifecycleHooks?.onError?.length) return { handled: false, error: err };
  let handled = false;
  for (const hook of lifecycleHooks.onError) {
    try { await hook(err, req, reply); handled = true; }
    catch (hookErr) { err = hookErr; }
  }
  return { handled, error: err };
}

const globalHooks = normalizeHooks(globalHooksMod);

${taskTable.length > 0 ? `const taskRoutes = [\n${taskTable.join('\n')}\n];\n` : ''}
async function handleFetch(request, env, ctx) {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    if (url.pathname === '/__health') {
      return new Response(JSON.stringify({ ok: true, framework: 'Vura' }), { headers: { 'Content-Type': 'application/json' } });
    }

    const match = matchRoute(url.pathname, method);
    if (!match) {
      // Server-mode pages, asked after the API table so no existing route
      // changes meaning. Asked explicitly rather than by calling the pages
      // handler and reading its status: what-fw answers an unmatched path with
      // its own HTML 404, which would turn every mistyped API path into a page.
      if (matchesPage(url.pathname)) return handlePage(request);
      ${notFoundBody}return new Response(JSON.stringify({ error: 'Not Found', path: url.pathname }), { status: 404, headers: { 'Content-Type': 'application/json' } });
    }

    const handlerFn = match.route.handlers[method];
    const routeHooks = normalizeHooks(match.route.handlers.hooks || match.route.handlers);
    const lifecycleHooks = mergeHooks(globalHooks, routeHooks);
    const routeSchema = match.route.handlers.schema;
    if (typeof handlerFn !== 'function') {
      return new Response(JSON.stringify({ error: 'Method Not Allowed' }), { status: 405, headers: { 'Content-Type': 'application/json' } });
    }

    const body = await parseBody(request);
    const req = {
      method,
      url: url.pathname,
      headers: withHeaderAccessors(Object.fromEntries(request.headers.entries())),
      params: match.params,
      query: Object.fromEntries(url.searchParams.entries()),
      body,
      parsedBody: body,
      __cf_env: env,
      __cf_ctx: ctx,
    };

    let statusCode = 200;
    const responseHeaders = { 'content-type': 'application/json' };
    let responseBody = null;
    // reply.headers is the header record itself, and the response below is
    // built from reply.headers rather than from this variable, so a hook that
    // replaces the property is read rather than ignored. cookieSession is why:
    // it commits a session by putting a Proxy here whose ownKeys/get traps add
    // set-cookie only when the session changed, which is the one seam that
    // covers a handler returning a plain object — that path never calls
    // reply.json. Without the property the hook crashed on a Proxy over undefined
    // before any handler ran; with it but reading the local, every plain-object
    // response silently lost its Set-Cookie. Measured in workerd: the Headers
    // constructor drives ownKeys, getOwnPropertyDescriptor and get on the
    // Proxy, so the injected header reaches the wire.
    const reply = {
      headers: responseHeaders,
      status(code) { statusCode = code; return reply; },
      header(name, value) { responseHeaders[name] = value; return reply; },
      json(data) { responseBody = JSON.stringify(data); return null; },
      send(data) { responseBody = data; return null; },
      redirect(url, status) { statusCode = status || 302; responseHeaders.location = url; responseBody = 'Redirecting to ' + url; return null; },
    };

    const startedAt = performance.now();
    let result;
    let hadError = false;
    try {
      await runHooks(lifecycleHooks.onRequest, req, reply);
      // Validation moved behind the onRequest hooks and inside the try, which
      // is where the generated dist/functions/ entry has always had it. It was
      // in front, and returning early: an unauthenticated caller got the
      // route's 400 schema report instead of the hooks file's 401, and
      // onResponse — documented as running once per request whatever the
      // outcome — never saw a rejected request at all.
      if (routeSchema && responseBody === null) {
        const validationError = validateRequest(req, routeSchema);
        if (validationError) {
          statusCode = validationError.statusCode;
          responseBody = JSON.stringify(validationError.body);
        }
      }
      // A hook that answered (reply.json/send/redirect) short-circuits the
      // handler. Without this the handler still ran behind a hook's 401: the
      // caller saw the 401, and the handler had already charged the API call,
      // written the row, or read the record it was being denied.
      if (responseBody === null) result = await handlerFn(req, reply);
    } catch (err) {
      hadError = true;
      // Only an error Vura constructed may choose its own status — see the
      // note in core's generateFunctionEntry. Brand-keyed rather than an
      // instanceof check because each bundle inlines its own copy of core.
      statusCode = err && err[Symbol.for('vura.http-error')] === true && err.statusCode ? err.statusCode : 500;
      const errorResult = await runOnError(err, req, reply, lifecycleHooks);
      if (!errorResult.handled && responseBody === null) {
        responseBody = JSON.stringify({ error: statusCode === 500 ? 'Internal Server Error' : (errorResult.error?.message || 'Request failed') });
      }
    } finally {
      const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
      await runOnResponse(lifecycleHooks.onResponse, req, reply, { statusCode, durationMs, hadError });
    }

    if (result instanceof Response) return result;
    if (responseBody !== null) return new Response(responseBody, { status: statusCode, headers: reply.headers });
    if (result && typeof result === 'object') return new Response(JSON.stringify(result), { status: statusCode, headers: reply.headers });
    return new Response(null, { status: 204 });
}

export default {
  async fetch(request, env, ctx) {
    return withSecurityHeaders(await handleFetch(request, env, ctx));
  },
${taskTable.length > 0 ? `
  async scheduled(event, env, ctx) {
    // Execute all task routes that have schedules
    const results = [];
    for (const task of taskRoutes) {
      if (task.schedule !== event.cron) continue;
      if (typeof task.handler === 'function') {
        try {
          const result = await task.handler({
            taskId: String(Date.now()),
            input: { _cron: true, _schedule: task.schedule },
            attempt: 1,
          });
          results.push({ task: task.name, status: 'completed', result });
        } catch (err) {
          results.push({ task: task.name, status: 'failed', error: err.message });
        }
      }
    }
    return results;
  },
` : ''}};
`;
}

// ─── Worker Handler Wrapper ───

/**
 * Wrap a CelsianJS app instance as a Cloudflare Worker fetch handler.
 *
 * CelsianJS already uses Web Standard Request/Response, so this is a thin wrapper
 * that passes Cloudflare env bindings and execution context to route handlers
 * via properties on the request object.
 *
 * @example
 * ```ts
 * import { createApp } from '@celsian/core';
 * import { createWorkerHandler } from '@celsian/vura-adapter-cloudflare';
 *
 * const app = createApp();
 * app.get('/hello', (req) => new Response('Hello!'));
 *
 * export default createWorkerHandler(app);
 * ```
 *
 * Responses get Vura's default security headers unless the app set its own;
 * `options.security` takes the same value as vura.config `security`.
 */
export function createWorkerHandler(app: CelsianApp, options: { security?: SecurityConfig } = {}): CloudflareWorkerHandler {
  const securityHeaders = resolveSecurityHeaders(checkSecurityConfig(options.security, 'createWorkerHandler security'));
  return {
    async fetch(
      request: Request,
      env: Record<string, unknown>,
      ctx: ExecutionContext,
    ): Promise<Response> {
      // Attach CF bindings to the request so handlers can access KV, D1, R2, etc.
      (request as CloudflareRequest).__cf_env = env;
      (request as CloudflareRequest).__cf_ctx = ctx;
      return withSecurityHeaders(await app.handle(request), securityHeaders);
    },
  };
}

// ─── Adapter Factory ───

/**
 * Create a Vura adapter for Cloudflare Workers deployment.
 *
 * @example
 * ```ts
 * // vura.config.ts
 * import { defineConfig } from '@celsian/vura-core';
 * import { cloudflareAdapter } from '@celsian/vura-adapter-cloudflare';
 *
 * export default defineConfig({
 *   adapter: cloudflareAdapter({
 *     name: 'my-api',
 *     compatibilityDate: '2024-12-01',
 *     kv: [{ binding: 'CACHE', id: 'abc123' }],
 *   }),
 * });
 * ```
 */
export function cloudflareAdapter(options: CloudflareAdapterOptions): ThenAdapter {
  return {
    name: 'cloudflare',

    async buildEnd(ctx: AdapterBuildContext): Promise<void> {
      const { manifest, projectRoot, outDir } = ctx;
      const unsupported = [manifest.middleware && 'middleware', manifest.actions?.length && 'actions'].filter(Boolean);
      if (unsupported.length > 0) {
        throw new Error(`[vura] cloudflare does not support ${unsupported.join(' and ')}; deploy this app to Node or Vura instead.`);
      }

      // Filter for serverless routes only
      const serverlessRoutes = manifest.api.filter(r => r.kind === 'serverless');
      const taskRoutes = manifest.api.filter(r => r.kind === 'task');

      const hotRoutes = manifest.api.filter(r => r.kind === 'hot');
      if (hotRoutes.length > 0) {
        const routeList = hotRoutes.map(r => r.urlPattern).join(', ');
        console.warn(
          `[vura] ${hotRoutes.length} hot route(s) cannot run on cloudflare and were not bundled: ${routeList} — deploy them to a persistent host (see /self-host/)`,
        );
      }

      const globalHooksFile = findGlobalHooksFile(projectRoot);

      // Pages. Static, client and hybrid pages are already rendered into
      // dist/static by `vura build`; server-mode pages need a renderer inside
      // the Worker. Both were dropped entirely until now — the build printed
      // the page table and shipped an API-only Worker.
      const serverPages = serverPagesOf(manifest);
      for (const warning of pageDegradations(manifest, 'Cloudflare Workers')) {
        console.warn(warning);
      }

      // Group routes by workerGroup config key (if specified in route config)
      const workerGroups = groupRoutesByWorker(serverlessRoutes, options.workerGroup);
      // Pages belong to the site, so they go to the default worker. A grouped
      // build whose routes all carry a group has no default worker at all, and
      // without this the pages would have nowhere to land and would be dropped
      // in silence a second time.
      if (manifest.pages.length > 0 && !workerGroups.__default__) {
        workerGroups.__default__ = [];
      }

      for (const [groupName, routes] of Object.entries(workerGroups)) {
        const isDefault = groupName === '__default__';
        const workerName = isDefault ? options.name : `${options.name}-${groupName}`;
        const workerDir = isDefault
          ? join(outDir, 'cloudflare')
          : join(outDir, 'cloudflare', groupName);

        await mkdir(workerDir, { recursive: true });

        // Wrangler consumes ESM regardless of extension, while Node 20 and
        // artifact-inspection tools require an explicit module boundary for
        // entry.js and the bundled route modules.
        await writeFile(
          join(workerDir, 'package.json'),
          JSON.stringify({ type: 'module' }, null, 2) + '\n',
        );

        // Prerendered pages, client bundles and public/ files, copied into
        // this worker's own directory: `wrangler deploy` uploads the assets
        // directory named in wrangler.toml and cannot reach a sibling like
        // dist/static. Only the default worker gets them — a grouped worker is
        // a slice of the API, not a second copy of the site.
        const assets = isDefault ? await collectPageAssets(outDir) : [];
        const assetsDir = join(workerDir, 'assets');
        let assetsWritten = new Set<string>();
        if (assets.length > 0) {
          assetsWritten = await copyPageAssets(assets, assetsDir);
          // Workers Static Assets answers these files before the Worker runs,
          // so the default security headers reach them through _headers.
          const headersFile = await writeAssetSecurityHeaders(assetsDir, resolveSecurityHeaders(ctx.security));
          if (headersFile) assetsWritten.add(headersFile);
        }

        // Generate wrangler.toml
        const groupOptions: CloudflareAdapterOptions = {
          ...options,
          name: workerName,
        };
        const toml = generateWranglerToml(
          groupOptions,
          routes,
          taskRoutes,
          assets.length > 0 ? './assets' : null,
        );
        await writeFile(join(workerDir, 'wrangler.toml'), toml);

        // The hooks file only has a request to wrap when this worker has HTTP
        // routes. A task-only group runs through `scheduled`, which never
        // reaches the fetch lifecycle, so it gets the empty stand-in — the same
        // rule core applies when it emits dist/functions/.
        const groupHooksFile = routes.length > 0 ? globalHooksFile : null;

        // Server-mode pages render inside this Worker. Only the default one:
        // a grouped worker serves the API slice its routes name.
        const groupServerPages = isDefault ? serverPages : [];

        // Generate worker entry (include task routes for scheduled handler)
        const entry = generateWorkerEntry(
          routes, projectRoot, workerDir, taskRoutes, groupHooksFile,
          groupServerPages.length > 0, isDefault && (manifest.pages.length > 0 || assets.length > 0),
          ctx.security,
        );
        await writeFile(join(workerDir, 'entry.js'), entry);
        const routesDir = join(workerDir, 'routes');
        const emitted = new Set<string>();
        const moduleNames = routeModuleFileNames([...routes, ...taskRoutes]);
        for (const route of [...routes, ...taskRoutes]) {
          const outfile = join(routesDir, moduleNames.get(route)!);
          await bundleRouteModule(route, projectRoot, outfile);
          emitted.add(outfile);
        }

        // The hooks bundle sits beside the entry rather than in routes/, so the
        // sweep below does not reach it. Reconcile it here for the same reason:
        // a project that deletes its hooks file must not keep shipping the last
        // build's copy.
        const hooksOutfile = join(workerDir, 'hooks.js');
        if (groupHooksFile) {
          await bundleGlobalHooksModule(groupHooksFile, projectRoot, hooksOutfile);
        } else {
          await rm(hooksOutfile, { force: true });
        }

        // The pages module, beside the entry that imports it. Same rule as
        // hooks.js: reconciled here so a project that deletes its last
        // server-mode page stops shipping the previous build's renderer.
        const pagesSourcePath = join(workerDir, 'pages.source.mjs');
        const pagesOutfile = join(workerDir, 'pages.js');
        if (groupServerPages.length > 0) {
          await writeFile(
            pagesSourcePath,
            generatePagesModuleSource(groupServerPages, projectRoot, workerDir),
          );
          await bundleServerPagesModule(pagesSourcePath, pagesOutfile, projectRoot, groupServerPages);
        } else {
          await rm(pagesSourcePath, { force: true });
          await rm(pagesOutfile, { force: true });
        }

        // A route deleted from src/ leaves its bundle here: entry.js stops
        // importing it and wrangler.toml is regenerated, so it is dead weight
        // rather than a live endpoint, but it still ships to Cloudflare with
        // everything else in this directory. Sweeping after the writes leaves a
        // build that failed partway with its previous, working output.
        await pruneStaleOutputs(routesDir, emitted);
        // Same reconciliation for the asset tree: a deleted page leaves its
        // rendered HTML here, and `wrangler deploy` uploads the whole directory.
        await pruneStaleOutputs(assetsDir, assetsWritten);
      }
    },
  };
}

// ─── Internal Types ───

/** Minimal CelsianJS app interface for the handler wrapper */
export interface CelsianApp {
  handle(request: Request): Promise<Response> | Response;
}

/** Request with Cloudflare bindings attached */
export interface CloudflareRequest extends Request {
  __cf_env: Record<string, unknown>;
  __cf_ctx: ExecutionContext;
}

/** Cloudflare Worker execution context */
export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

/** Cloudflare Worker module format handler */
export interface CloudflareWorkerHandler {
  fetch(
    request: Request,
    env: Record<string, unknown>,
    ctx: ExecutionContext,
  ): Promise<Response>;
}

// ─── Helpers ───

function routeToVarName(route: ApiRoute): string {
  return 'route_' + route.urlPattern
    .replace(/^\//, '')
    .replace(/[^a-zA-Z0-9_]/g, '_')
    .replace(/_+/g, '_');
}

function routeModuleFileName(route: ApiRoute): string {
  const name = route.filePath
    .replace(/\.[cm]?tsx?$/, '')
    .replace(/[^a-zA-Z0-9_/-]/g, '_')
    .replace(/[/-]+/g, '_');
  let start = 0, end = name.length;
  while (start < end && name[start] === '_') start++;
  while (end > start && name[end - 1] === '_') end--;
  return name.slice(start, end) + '.js';
}

// Reserve every legacy basename before allocating collision suffixes, so a
// user file already named like a suffix cannot overwrite a disambiguated route.
function routeModuleFileNames(routes: ApiRoute[]): Map<ApiRoute, string> {
  const counts = new Map<string, number>();
  for (const route of routes) {
    const name = routeModuleFileName(route);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const used = new Set(counts.keys());
  const names = new Map<ApiRoute, string>();
  for (const [index, route] of routes.entries()) {
    const base = routeModuleFileName(route);
    let name = base;
    if (counts.get(base)! > 1) {
      let suffix = index;
      do { name = base.slice(0, -3) + `_${suffix++}.js`; } while (used.has(name));
      used.add(name);
    }
    names.set(route, name);
  }
  return names;
}

async function bundleRouteModule(route: Pick<ApiRoute, 'filePath'>, projectRoot: string, outfile: string): Promise<void> {
  const absPath = join(projectRoot, route.filePath);
  if (!existsSync(absPath)) {
    throw new Error(`Route source not found for ${route.filePath}: ${absPath}`);
  }

  const { build: esbuild } = await import('esbuild');
  await mkdir(dirname(outfile), { recursive: true });
  await esbuild({
    entryPoints: [absPath],
    bundle: true,
    format: 'esm',
    target: 'es2022',
    platform: 'neutral',
    outfile,
    nodePaths: [
      join(projectRoot, 'node_modules'),
      join(process.cwd(), 'node_modules'),
      join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules'),
    ],
    plugins: [vuraCoreRuntimeShimPlugin()],
    external: ['what-framework', 'what-framework/*'],
  });
}

/**
 * Find the project's conventional global hooks file, if it has one.
 *
 * Same list core, the CLI's dev server and the Vite plugin all read, so a file
 * the dev server picks up is the file the deployment artifact gets.
 */
function findGlobalHooksFile(projectRoot: string): string | null {
  for (const filename of GLOBAL_HOOKS_FILENAMES) {
    if (existsSync(join(projectRoot, filename))) return filename;
  }
  return null;
}

/**
 * Bundle the global hooks file for the Worker, next to the entry that imports
 * it. Same esbuild settings as a route module, so the same runtime-shim
 * allowlist decides what a hooks file may import.
 *
 * A hooks file that cannot be bundled fails the build. It is not skipped and
 * not warned over. The headline use of this file is an app-wide authorization
 * check — the docs hand `cookieSession()` and `createJWTGuard()` straight into
 * it — so degrading would ship a worker whose auth layer is missing while the
 * build reports success. That is exactly the failure this wiring exists to
 * close, reintroduced with a different cause. An unbuildable hooks file is a
 * fixable mistake; a deploy that silently lost its authorization is not.
 */
async function bundleGlobalHooksModule(
  hooksFile: string,
  projectRoot: string,
  outfile: string,
): Promise<void> {
  try {
    await bundleRouteModule({ filePath: hooksFile }, projectRoot, outfile);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `[vura] global hooks file ${hooksFile} could not be bundled for Cloudflare Workers.\n` +
      'Workers have no Node built-ins and only the @celsian/vura-core exports on the runtime-shim ' +
      'allowlist are available, so a hooks file importing outside that set cannot be deployed. ' +
      'Fix the import, or move the code into the routes that need it. It cannot be dropped: ' +
      'a hooks file is where an app-wide authorization check lives.\n' +
      detail,
    );
  }
}

/**
 * Bundle the generated pages module for the Worker.
 *
 * A page that cannot be bundled fails the build, by name, with the pages
 * listed. It is not skipped and not warned over, for the same reason the hooks
 * file is not: the whole defect being fixed here is a build that reported
 * success and served no pages. Degrading to "API-only Worker, quietly" would be
 * that defect with a new cause.
 */
async function bundleServerPagesModule(
  sourcePath: string,
  outfile: string,
  projectRoot: string,
  pages: PageRoute[],
): Promise<void> {
  try {
    await bundlePagesModule({ sourcePath, outfile, projectRoot, corePackageDir: CORE_PACKAGE_DIR });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `[vura] server-mode page(s) could not be bundled for Cloudflare Workers: ${pages.map(p => p.filePath).join(', ')}.\n` +
      'Workers have no Node built-ins, so a page, layout or loader that imports one cannot be deployed there. ' +
      'Move the Node-only work into an API route the page fetches, or deploy the page to a persistent host ' +
      '(see /self-host/). It cannot be dropped: a build that ships without its pages serves 404 for every one of them.\n' +
      detail,
    );
  }
}

function toDateString(date: Date): string {
  return date.toISOString().split('T')[0]!;
}

/**
 * Group routes by their worker group. Routes can specify a worker group
 * in their config (e.g., `export const route = { kind: 'serverless', worker: 'auth' }`).
 * Routes without a group go into '__default__'.
 */
function groupRoutesByWorker(
  routes: ApiRoute[],
  groupKey?: string,
): Record<string, ApiRoute[]> {
  if (!groupKey) {
    return { __default__: routes };
  }

  const groups: Record<string, ApiRoute[]> = {};

  for (const route of routes) {
    const group = (route.config[groupKey] as string) ?? '__default__';
    if (!groups[group]) {
      groups[group] = [];
    }
    groups[group].push(route);
  }

  return groups;
}
