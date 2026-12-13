/**
 * Build-time page rendering.
 *
 * `vura build` renders each concrete build-time URL here, once:
 *   - static and hybrid: the page inside its layouts, with their loaders run
 *     without a request; a hybrid page also gets its browser module to hydrate
 *   - client: a loading shell, the browser module that mounts the page, and
 *     its layouts' loader data
 * Server pages render per request, in runtime/pages.ts.
 *
 * Also generates the browser entry for client and hybrid pages.
 * Uses What Framework's renderToString (required peer dependency).
 */

import { readFileSync } from 'node:fs';
import { writeFile, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { renderToString } from 'what-framework/server';
import { h } from 'what-framework';
import {
  createLoaderContext,
  isLoaderNotFound,
  isLoaderRedirect,
  LoaderDataProvider,
  runLoaderChain,
  serializeLoaderPayload,
  type Loader,
  type LoaderSegment,
} from './runtime/loader.js';
import { extractPageConfig, type PageRoute } from './manifest.js';
import { planStaticPages, type RenderPage, type StaticPathsResult } from './static-paths.js';
import { documentShell, wrapDocument, escapeHtml, formatDevErrorHtml, DEFAULT_PAGE_TITLE, CLIENT_PAGE_SHELL } from './document.js';
import type { DocumentOptions } from './document.js';
import type { PageComponent, PageModuleConfig } from './runtime/pages.js';

/** What the build reads from a page or layout module. */
export interface StaticPageModule {
  default?: PageComponent;
  page?: PageModuleConfig & { props?: Record<string, unknown> };
  loader?: Loader;
  getServerData?: LoaderSegment['getServerData'];
  getStaticPaths?: () => StaticPathsResult | Promise<StaticPathsResult>;
}

export interface PageRenderResult {
  urlPattern: string;
  filePath: string;
  html: string;
  outputPath: string;
}

export interface StaticRenderOptions {
  /** Browser module paths keyed by page filePath, emitted relative to dist/static root. */
  clientScripts?: Record<string, string>;
  /** Shared chunks each page's browser module imports, keyed like `clientScripts`. */
  clientPreloads?: Record<string, string[]>;
  /**
   * Whether a layout exports a loader. A client page loads only these layouts
   * at build time; see `clientLayoutPayload`.
   */
  layoutHasLoader?: (layoutPath: string) => boolean;
}

/** Whether a layout file exports a loader, read from its source without importing it. */
export function layoutExportsLoader(projectRoot: string, layoutPath: string): boolean {
  return extractPageConfig(readFileSync(join(projectRoot, layoutPath), 'utf8')).hasLoader;
}

/**
 * Run a build-time page's loader segments with no request.
 *
 * notFound()/redirect() have no meaning here, since there is no request to
 * answer, so they become a build error that says so instead of a stack trace
 * from inside the loader machinery.
 */
async function runBuildTimeLoaders(page: RenderPage, segments: LoaderSegment[]) {
  const ctx = createLoaderContext({ params: page.params ?? {}, url: page.urlPattern, query: {} });
  try {
    return await runLoaderChain(segments, ctx);
  } catch (err) {
    if (isLoaderNotFound(err) || isLoaderRedirect(err)) {
      throw new Error(
        `[vura] ${page.filePath}: a build-time loader called ${isLoaderNotFound(err) ? 'notFound()' : 'redirect()'}, ` +
          `which only works for a page rendered per request. Set page mode to 'server' if this page needs request-time control flow.`,
      );
    }
    throw err;
  }
}

/**
 * The loader payload for a client page's layout chain.
 *
 * A client page renders only in the browser, but its layouts read
 * `useLoaderData()` like any layout. Their loaders run once, with the same
 * no-request context as a static page, and the data is serialized under the
 * same `layout:<i>` keys the browser entry hands to each layout. The page's
 * own loader does not run for a client page.
 *
 * `layoutModules` lines up with `page.layouts`; an entry is undefined for a
 * layout without a loader, which is never imported.
 */
export async function clientLayoutPayload(
  page: PageRoute,
  layoutModules: ReadonlyArray<StaticPageModule | undefined>,
): Promise<string> {
  const segments: LoaderSegment[] = layoutModules.map((layout, i) => ({
    id: `layout:${i}`,
    loader: layout?.loader as LoaderSegment['loader'],
  }));
  if (!segments.some((segment) => typeof segment.loader === 'function')) return '';
  return serializeLoaderPayload((await runBuildTimeLoaders(page, segments)).byId);
}

/**
 * Render every build-time page (static, hybrid and client) into
 * `<outDir>/static/`. Server pages are skipped: they render per request.
 *
 * A page module exports its component as `default`, and optionally a `page`
 * config (title, meta, styles, scripts, head, props) and a `loader`.
 */
export async function renderStaticPages(
  pages: PageRoute[],
  loadModule: (filePath: string) => Promise<StaticPageModule>,
  outDir: string,
  options: StaticRenderOptions = {},
): Promise<PageRenderResult[]> {
  const buildTimePages = pages.filter(p => p.mode !== 'server');
  const results: PageRenderResult[] = [];

  // Preload unique page and layout modules in parallel without leaking
  // unhandled rejections; per-page error attribution stays in the loop below.
  type SettledMod = { ok: true; value: StaticPageModule } | { ok: false; error: unknown };
  const preloadPaths: string[] = [];
  const preloadSet = new Set<string>();
  const enqueuePath = (fp: string) => {
    if (!preloadSet.has(fp)) {
      preloadSet.add(fp);
      preloadPaths.push(fp);
    }
  };
  for (const page of buildTimePages) {
    enqueuePath(page.filePath);
    for (const lp of page.layouts ?? []) {
      if (page.mode !== 'client' || options.layoutHasLoader?.(lp)) enqueuePath(lp);
    }
  }
  const preloaded = new Map<string, Promise<SettledMod>>();
  const ensureLoaded = (fp: string): Promise<SettledMod> => {
    let p = preloaded.get(fp);
    if (!p) {
      p = loadModule(fp).then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      );
      preloaded.set(fp, p);
    }
    return p;
  };
  let nextLoad = 0;
  const startNext = async (): Promise<void> => {
    while (nextLoad < preloadPaths.length) {
      await ensureLoaded(preloadPaths[nextLoad++]!);
    }
  };
  const preloading = Promise.all(Array.from({ length: Math.min(16, preloadPaths.length) }, startNext));

  const cachedLoad = async (fp: string): Promise<StaticPageModule> => {
    const settled = await ensureLoaded(fp);
    if (!settled.ok) throw settled.error;
    return settled.value;
  };

  const dirCache = new Map<string, Promise<unknown>>();
  const ensureDir = (dir: string) => {
    let p = dirCache.get(dir);
    if (!p) {
      p = mkdir(dir, { recursive: true });
      dirCache.set(dir, p);
    }
    return p;
  };
  const pendingWrites = new Set<Promise<void>>();
  let writeError: unknown = null;
  const enqueueWrite = async (outputPath: string, html: string) => {
    if (writeError) throw writeError;
    if (pendingWrites.size >= 32) await Promise.race(pendingWrites);
    const task = ensureDir(dirname(outputPath))
      .then(() => writeFile(outputPath, html))
      .catch((err) => { writeError ??= err; })
      .finally(() => { pendingWrites.delete(task); });
    pendingWrites.add(task);
  };

  try {
    for (const page of await planStaticPages(pages, cachedLoad, outDir)) {
      try {
        const result = await renderOnePage(page, cachedLoad, outDir, options, enqueueWrite);
        if (result) results.push(result);
      } catch (err) {
        // Name the page. Without this the CLI prints only the error's own
        // message, so a component that throws during prerender reports e.g.
        // "useSignal() can only be called inside a component function" with no
        // file, no route and no stack, for a project that may have fifty pages.
        if (err instanceof Error && !err.message.startsWith('[vura] ')) {
          err.message = `[vura] ${page.filePath} (${page.urlPattern}) failed to render at build time: ${err.message}`;
        }
        throw err;
      }
    }
    await Promise.all(pendingWrites);
    if (writeError) throw writeError;
  } finally {
    await Promise.allSettled([preloading, ...pendingWrites]);
  }

  return results;
}

async function renderOnePage(
  page: RenderPage,
  loadModule: (filePath: string) => Promise<StaticPageModule>,
  outDir: string,
  options: StaticRenderOptions,
  writeHtml: (outputPath: string, html: string) => Promise<void>,
): Promise<PageRenderResult | null> {
  const mod = await loadModule(page.filePath);
  const Component = mod.default;
  const pageConfig = mod.page ?? {};

  if (typeof Component !== 'function') {
    console.warn(`  [vura] Warning: ${page.filePath} has no default export component`);
    return null;
  }

  let bodyHtml: string;
  let loaderPayload = '';
  const scripts = [...(pageConfig.scripts ?? [])];
  const preloads = options.clientPreloads?.[page.filePath] ?? [];

  if (page.mode === 'client') {
    // Client mode: minimal shell, JS does the rendering
    bodyHtml = CLIENT_PAGE_SHELL;
    const clientScript = options.clientScripts?.[page.filePath];
    if (clientScript) scripts.push(clientScript);
    else scripts.push(`/${page.filePath.replace(/\.(tsx|jsx|ts|js)$/, '.js')}`);
    const layoutMods = await Promise.all(
      (page.layouts ?? []).map((layoutPath) =>
        options.layoutHasLoader?.(layoutPath) ? loadModule(layoutPath) : undefined,
      ),
    );
    loaderPayload = await clientLayoutPayload(page, layoutMods);
  } else {
    // Static and hybrid: pre-render the component.
    //
    // A build-time loader runs HERE, once per URL, with no request. That is
    // the whole difference between `static` and `server`: same loader code,
    // resolved at build instead of per request. `ctx.request` is absent, which
    // is why LoaderContext declares it optional.
    // The layout chain runs here exactly as it does on the server path, so a
    // static or hybrid page renders inside its `_layout.tsx` in the build as
    // it does in `vura dev`. The loader segments are keyed the same way as the
    // server path (`layout:0`, `layout:1`, `page`), which is what lets a hybrid page's
    // browser bundle rebuild the same tree from the serialized payload.
    const layoutMods: StaticPageModule[] = [];
    for (const layoutPath of page.layouts ?? []) {
      layoutMods.push(await loadModule(layoutPath));
    }

    const segments: LoaderSegment[] = [
      ...layoutMods.map((layout, i) => ({ id: `layout:${i}`, loader: layout.loader })),
      { id: 'page', loader: mod.loader, getServerData: mod.getServerData },
    ];
    const loaded = await runBuildTimeLoaders(page, segments);
    const pageData = loaded.data[loaded.data.length - 1];
    const legacyProps =
      typeof mod.loader !== 'function' && typeof mod.getServerData === 'function' && pageData && typeof pageData === 'object'
        ? (pageData as Record<string, unknown>)
        : undefined;

    // h(), not a direct call: a component invoked directly has no component
    // context, so every What hook inside it — including the useContext that
    // useLoaderData is built on — has nothing to read.
    const pageComponent: PageComponent = Component;
    const routeProps = page.params ? { params: page.params } : {};
    let vnode = h(
      LoaderDataProvider,
      { value: pageData },
      h(pageComponent, { ...(pageConfig.props ?? {}), ...legacyProps, ...routeProps }),
    );
    for (let i = layoutMods.length - 1; i >= 0; i--) {
      const Layout: PageComponent | undefined = layoutMods[i]?.default;
      if (typeof Layout === 'function') {
        vnode = h(
          LoaderDataProvider,
          { value: loaded.data[i] },
          h(Layout, { children: vnode, ...routeProps }),
        );
      }
    }
    bodyHtml = renderToString(vnode);
    if (typeof bodyHtml === 'string' && /^\s*&lt;/.test(bodyHtml)) {
      console.warn(
        `  [vura] Warning: ${page.filePath} returned an HTML string — it will be escaped and render as literal text. Return JSX / h() nodes instead.`,
      );
    }
    if (page.mode === 'hybrid') {
      // Each URL shares one browser bundle, even when the page has no loader.
      // Preserve route props separately from the page/layout loader scopes.
      if (page.params) loaded.byId.params = page.params;
      if (legacyProps) loaded.byId.legacy = true;
      // Hybrid pages include their browser bundle for hydration/island code.
      const clientScript = options.clientScripts?.[page.filePath];
      if (clientScript) scripts.push(clientScript);
    }
    loaderPayload = serializeLoaderPayload(loaded.byId);
  }

  // Wrap in full HTML document
  const html = wrapDocument(bodyHtml, {
    title: pageConfig.title ?? DEFAULT_PAGE_TITLE,
    meta: pageConfig.meta ?? [],
    styles: pageConfig.styles ?? [],
    scripts,
    preloads,
    head: pageConfig.head ?? '',
    lang: pageConfig.lang,
    dir: pageConfig.dir,
    bodyEnd: loaderPayload,
  });

  // Determine output path
  const outputPath = join(outDir, 'static', page.diskPath ?? page.urlPattern, 'index.html');

  await writeHtml(outputPath, html);

  return {
    urlPattern: page.urlPattern,
    filePath: page.filePath,
    html,
    outputPath,
  };
}

// ─── Client Entry Generator ───

/**
 * Generate the browser entry source for a client/hybrid page.
 *
 * The emitted module imports the page component and actually boots it:
 *   - client: mount() — clears the "Loading..." shell and renders fresh
 *   - hybrid: hydrate() — attaches to the build-time prerendered DOM
 *
 * Bundlers must compile this with the page's resolveDir so the relative
 * page import resolves (the CLI feeds it to esbuild via stdin).
 * Without this wrapper the bundle is just `export default Component` and
 * nothing ever calls mount — the shell stays at "Loading..." forever.
 */
export function generateClientPageEntry(
  pageImportSpecifier: string,
  mode: 'client' | 'hybrid',
  options: { dev?: boolean; layoutImportSpecifiers?: string[] } = {},
): string {
  const boot = mode === 'hybrid' ? 'hydrate' : 'mount';
  // When a client/hybrid page throws during its initial render, mount()/hydrate()
  // leaves the #app shell empty — the user gets a blank white page and the only
  // signal is a console error. Guard the boot so a readable panel renders
  // instead. In dev the panel shows the message + stack; in prod it stays
  // generic so stack traces are not leaked to end users.
  const dev = options.dev === true ? 'true' : 'false';
  const layouts = options.layoutImportSpecifiers ?? [];
  const layoutImports = layouts
    .map((spec, i) => `import _Layout${i} from ${JSON.stringify(spec)};`)
    .join('\n');
  const layoutList = `[${layouts.map((_, i) => `_Layout${i}`).join(', ')}]`;

  return `import Component, * as _pageMod from ${JSON.stringify(pageImportSpecifier)};
import { h, ${boot} } from 'what-framework';
import { LoaderDataProvider as _LoaderDataProvider, readLoaderPayload as _readLoaderPayload } from '@celsian/vura-core/client';
${layoutImports}

const _root = document.getElementById('app') || document.body;
// The server serialized every segment's loader data into the document. Re-open
// the same scopes on the client so useLoaderData() reads on hydrate what it
// read during the server render, instead of throwing "no loader" in the
// browser. The layout chain is rebuilt here for the same reason: the server
// rendered the page inside its layouts, so hydration has to walk the same tree
// or it will not match the DOM it is given.
const _payload = _readLoaderPayload() || {};
const _segment = (key) =>
  Object.prototype.hasOwnProperty.call(_payload, key) ? _payload[key] : undefined;
const _routeProps = _segment('params') ? { params: _payload.params } : {};
const _props = { ...(_pageMod.page && _pageMod.page.props), ...(_segment('legacy') && _payload.page), ..._routeProps };
const _hasLoaderData = Object.prototype.hasOwnProperty.call(_payload, 'page');
let _tree = _hasLoaderData
  ? h(_LoaderDataProvider, { value: _payload.page }, h(Component, _props))
  : h(Component, _props);
const _layouts = ${layoutList};
for (let _i = _layouts.length - 1; _i >= 0; _i--) {
  const _Layout = _layouts[_i];
  if (typeof _Layout !== 'function') continue;
  _tree = h(_LoaderDataProvider, { value: _segment('layout:' + _i) }, h(_Layout, { children: _tree, ..._routeProps }));
}
try {
  ${boot}(_tree, _root);
} catch (_err) {
  _renderVuraBootError(_root, _err, ${dev});
}

function _renderVuraBootError(root, err, dev) {
  console.error('[vura] page failed to ${boot}:', err);
  const message = err && err.message ? String(err.message) : String(err);
  const stack = dev && err && err.stack ? String(err.stack) : '';
  try { root.innerHTML = ''; } catch (_) { /* the panel below still renders */ }
  const box = document.createElement('div');
  box.setAttribute('role', 'alert');
  box.style.cssText = 'margin:2rem auto;max-width:42rem;padding:1.25rem 1.5rem;border:1px solid #f3b0b0;border-radius:8px;background:#fff5f5;color:#7f1d1d;font:14px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace';
  const title = document.createElement('strong');
  title.style.cssText = 'display:block;font-size:15px;margin-bottom:.5rem';
  title.textContent = dev ? 'This page failed to render' : 'Something went wrong';
  box.appendChild(title);
  const detail = document.createElement('div');
  detail.textContent = dev ? message : 'An unexpected error occurred while loading this page.';
  box.appendChild(detail);
  if (stack) {
    const pre = document.createElement('pre');
    pre.style.cssText = 'margin:.75rem 0 0;padding:.75rem;overflow:auto;background:#1a1a1a;color:#f4f4f4;border-radius:6px;font-size:12px;white-space:pre-wrap';
    pre.textContent = stack;
    box.appendChild(pre);
  }
  root.appendChild(box);
}
`;
}

// ─── Document Wrapper ───

// The shell itself lives in document.ts, which imports nothing: `runtime/pages.ts`
// needs it inside a Cloudflare Worker bundle, and this module's `node:fs` /
// `node:path` imports cannot resolve there. Re-exported so `wrapDocument` and
// `escapeHtml` keep the import path the docs and the vite plugin already use.
export { documentShell, wrapDocument, escapeHtml, formatDevErrorHtml, DEFAULT_PAGE_TITLE, CLIENT_PAGE_SHELL };
export type { DocumentOptions };
