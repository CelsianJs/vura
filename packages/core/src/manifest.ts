import { readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep, parse as parsePath } from 'node:path';
import {
  maskNonCode,
  readPageConfig,
  readRouteConfig,
  readRouteExports,
  hasLegacyServerImport,
} from '@celsian/vura-compiler';
import type { VuraConfig } from './config.js';
import { preloadImages, type ImagePreload } from './document.js';
import { ACTIONS_DIR, actionModuleId, extractActionExports } from './actions-scan.js';

// Keep existing core type imports compatible while the contract owns the DTO.
import type {
  RouteKind, PageMode, HttpMethod, ApiRoute, PageRoute, LayoutRoute, ActionModule, RouteManifest,
} from '@celsian/vura-contract';
export type {
  RouteKind, PageMode, HttpMethod, ApiRoute, PageRoute, LayoutRoute, ActionModule, RouteManifest,
} from '@celsian/vura-contract';

// ─── API Route Exports ───

/**
 * Extract exported HTTP methods, route config, and websocket presence from a
 * source file. Route config uses the compiler's restricted static-literal
 * parser; application modules are never imported or evaluated during scanning.
 */
export function extractApiExports(source: string, defaultKind?: RouteKind): {
  methods: HttpMethod[];
  kind: RouteKind;
  hasWebsocket: boolean;
  config: Record<string, unknown>;
} {
  const code = maskNonCode(source);
  const { methods, hasWebsocket } = readRouteExports(source, code);
  const { kind, config } = readRouteConfig(source, defaultKind, code);

  return { methods, kind, hasWebsocket, config };
}

/**
 * Extract page config: export const page = { mode: 'static' }
 */
export function extractPageConfig(source: string, defaultMode: PageMode = 'static'): {
  mode: PageMode;
  hasLoader: boolean;
  hasGetServerData: boolean;
  config: Record<string, unknown>;
} {
  let mode = defaultMode;
  const code = maskNonCode(source);
  const config = readPageConfig(source, code);
  // Validate literal hints before publishing a server page that cannot render.
  if (config.imagePreloads !== undefined) preloadImages(config.imagePreloads as unknown as ImagePreload[]);
  const modeWasDeclared = typeof config.mode === 'string' && isPageMode(config.mode);
  if (modeWasDeclared) {
    mode = config.mode as PageMode;
  }

  // Detect the server-data exports. `loader` is the current one; getServerData
  // is its deprecated predecessor and infers the same mode.
  const hasLoader = /export\s+(?:async\s+)?function\s+loader\b|export\s+(?:const|let)\s+loader\b/.test(code);
  const hasGetServerData = /export\s+(?:async\s+)?function\s+getServerData|export\s+(?:const|let)\s+getServerData/.test(code);

  // Inference only fills in a mode nobody declared. A page that declares
  // mode: 'static' keeps it even with a loader, which then runs at build time
  // (RFC 0001).
  if (!modeWasDeclared) {
    if (hasLoader ||
        hasGetServerData ||
        hasLegacyServerImport(source) ||
        /useSWR|useQuery|useServerData/.test(code)) {
      mode = 'server';
    }
  }

  return { mode, hasLoader, hasGetServerData, config };
}

// ─── File Scanner ───

/**
 * Convert a file path to a URL pattern.
 * src/api/users/[id].ts → /api/users/:id
 * src/pages/blog/[slug].jsx → /blog/:slug
 */
export function fileToUrlPattern(filePath: string, prefix: string): string {
  const { dir, name } = parsePath(filePath);

  let url = dir ? `${prefix}/${dir}` : prefix;
  if (name !== 'index') {
    url += `/${name}`;
  }

  url = replaceSegments(url, '[', ']', value => ':' + value);

  // Convert [...param] to *param (catch-all)
  url = url.replace(/:\.\.\.(\w+)/g, '*$1');

  url = replaceSegments(url, '/(', ')', () => '');

  return url || '/';
}

function replaceSegments(source: string, open: string, close: string, replace: (value: string) => string): string {
  const parts: string[] = [];
  let cursor = 0;
  for (;;) {
    const start = source.indexOf(open, cursor);
    if (start < 0) break;
    const end = source.indexOf(close, start + open.length);
    if (end < 0) break;
    const value = source.slice(start + open.length, end);
    parts.push(source.slice(cursor, start), value ? replace(value) : source.slice(start, end + close.length));
    cursor = end + close.length;
  }
  return parts.join('') + source.slice(cursor);
}

/** An fs error that only means the path, or a folder on it, is not there. */
export function isMissingDir(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Recursively scan a directory for route files.
 */
async function scanDir(dir: string, extensions: string[]): Promise<string[]> {
  const files: string[] = [];

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (isMissingDir(err)) return files;
    throw err; // unreadable: a scan that silently skips routes is worse
  }

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      // Skip _prefixed dirs (layouts, private) and node_modules
      if (!entry.name.startsWith('_') && entry.name !== 'node_modules') {
        files.push(...await scanDir(fullPath, extensions));
      }
    } else {
      const ext = entry.name.slice(entry.name.lastIndexOf('.'));
      if (extensions.includes(ext)) {
        files.push(fullPath);
      }
    }
  }

  return files;
}

/**
 * Layout file name patterns (without extension).
 * Supports both `layout.tsx` and `_layout.tsx` conventions.
 */
const LAYOUT_NAMES = new Set(['layout', '_layout']);

/**
 * Check if a filename (without extension) is a layout file.
 */
function isLayoutFile(name: string): boolean {
  return LAYOUT_NAMES.has(name);
}

async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  }));
  return results;
}

/** Single-pass recursive scan collecting layout files and non-private page files. */
async function scanPagesAndLayouts(
  projectRoot: string,
  dir: string,
  extensions: string[],
  baseDir: string = dir,
  inPrivateDir = false,
): Promise<{ layouts: LayoutRoute[]; pageFiles: string[] }> {
  const layouts: LayoutRoute[] = [];
  const pageFiles: string[] = [];

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (isMissingDir(err)) return { layouts, pageFiles };
    throw err;
  }

  const subdirs: Array<{ path: string; priv: boolean }> = [];
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') {
        subdirs.push({ path: fullPath, priv: inPrivateDir || entry.name.startsWith('_') });
      }
    } else {
      const dot = entry.name.lastIndexOf('.');
      const ext = dot >= 0 ? entry.name.slice(dot) : '';
      if (!extensions.includes(ext)) continue;
      const nameWithoutExt = entry.name.slice(0, dot);
      if (isLayoutFile(nameWithoutExt)) {
        const relDir = relative(baseDir, dir).split(sep).join('/');
        layouts.push({
          filePath: relative(projectRoot, fullPath).split(sep).join('/'),
          dirPattern: relDir || '',
        });
      } else if (!inPrivateDir) {
        pageFiles.push(fullPath);
      }
    }
  }

  if (subdirs.length > 0) {
    const nested = await Promise.all(subdirs.map((sub) => scanPagesAndLayouts(projectRoot, sub.path, extensions, baseDir, sub.priv)));
    for (const part of nested) {
      layouts.push(...part.layouts);
      pageFiles.push(...part.pageFiles);
    }
  }

  return { layouts, pageFiles };
}

/**
 * Build the layout chain for a given page.
 * Walks up the directory tree from the page's directory to the root,
 * collecting layout files. Returns them outermost-first.
 */
function buildLayoutChain(
  pageRelPath: string,
  layoutByDir: Map<string, string>,
): string[] {
  const parts = pageRelPath.split('/');
  parts.pop();

  const chain: string[] = [];
  const rootLayout = layoutByDir.get('');
  if (rootLayout) chain.push(rootLayout);
  let accumulated = '';
  for (const part of parts) {
    accumulated = accumulated ? `${accumulated}/${part}` : part;
    const layout = layoutByDir.get(accumulated);
    if (layout) chain.push(layout);
  }

  return chain;
}

export function routingOptions(root: string, config: Pick<VuraConfig, 'api' | 'pages'>, file = '') {
  const name = file ? `${file} ` : '';
  const sourceDir = (dir: string, key: string) => {
    if (typeof dir === 'string' && dir.trim()) {
      const path = relative(root, resolve(root, dir)).split(sep).join('/');
      if (path && !isAbsolute(path) && path !== '..' && !path.startsWith('../')) return path;
    }
    throw new Error(`${name}${key} must name a directory inside the project root.`);
  };
  const { dir: pagesDir = 'src/pages', defaultMode = 'static' } = config.pages ?? {};
  if (!['static', 'server', 'client', 'hybrid'].includes(defaultMode)) {
    throw new Error(`${name}pages.defaultMode must be static, server, client, or hybrid.`);
  }
  const { dir: apiDir = 'src/api', defaultKind = 'serverless' } = config.api ?? {};
  if (!['serverless', 'hot', 'task'].includes(defaultKind)) {
    throw new Error(`${name}api.defaultKind must be serverless, hot, or task.`);
  }
  return {
    pagesDir: sourceDir(pagesDir, 'pages.dir'),
    apiDir: sourceDir(apiDir, 'api.dir'),
    defaultMode,
    defaultKind,
  };
}

/**
 * Scan the project and build a complete route manifest.
 */
export async function buildManifest(
  projectRoot: string,
  config: Pick<VuraConfig, 'api' | 'pages'> = {},
): Promise<RouteManifest> {
  const routing = routingOptions(projectRoot, config);
  const apiDir = join(projectRoot, routing.apiDir);
  const pagesDir = join(projectRoot, routing.pagesDir);

  const pageExtensions = ['.tsx', '.jsx', '.ts', '.js'];
  const [apiFiles, { layouts, pageFiles }, middleware, actions] = await Promise.all([
    scanDir(apiDir, ['.ts', '.js', '.mjs']),
    scanPagesAndLayouts(projectRoot, pagesDir, pageExtensions),
    findMiddlewareFile(projectRoot),
    scanActions(projectRoot),
  ]);

  const layoutByDir = new Map<string, string>();
  for (const layout of layouts) {
    if (!layoutByDir.has(layout.dirPattern)) layoutByDir.set(layout.dirPattern, layout.filePath);
  }

  const [apiResults, pages] = await Promise.all([
    mapBounded(apiFiles, 32, async (file): Promise<ApiRoute | null> => {
      const source = await readFile(file, 'utf-8');
      const relPath = relative(apiDir, file).split(sep).join('/');
      const { methods, kind, hasWebsocket, config } = extractApiExports(source, routing.defaultKind);
      // Skip files with no HTTP exports, unless it's a ws-only hot route.
      if (methods.length === 0 && !(kind === 'hot' && hasWebsocket)) return null;
      return {
        filePath: relative(projectRoot, file).split(sep).join('/'),
        urlPattern: fileToUrlPattern(relPath, '/api'),
        methods,
        kind,
        hasWebsocket,
        config,
      };
    }),
    mapBounded(pageFiles, 32, async (file): Promise<PageRoute> => {
      const source = await readFile(file, 'utf-8');
      const relPath = relative(pagesDir, file).split(sep).join('/');
      const { mode, hasLoader, hasGetServerData, config } = extractPageConfig(source, routing.defaultMode);
      const layoutChain = buildLayoutChain(relPath, layoutByDir);
      return {
        filePath: relative(projectRoot, file).split(sep).join('/'),
        urlPattern: fileToUrlPattern(relPath, ''),
        mode,
        hasLoader,
        hasGetServerData,
        ...(layoutChain.length > 0 ? { layouts: layoutChain } : {}),
        config,
      };
    }),
  ]);
  const api = apiResults.filter((r): r is ApiRoute => r !== null);

  return {
    api,
    pages,
    layouts,
    ...(middleware ? { middleware } : {}),
    actions,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Scan `src/actions/` for server actions. This is the one list of them: the
 * server registers what is on it, and a page gets a stub for nothing else.
 *
 * A file that exports no functions is skipped rather than reported: a module of
 * shared constants living beside the actions is a reasonable thing to write,
 * and it has no endpoints to mount.
 */
export async function scanActions(projectRoot: string): Promise<ActionModule[]> {
  const actionsDir = join(projectRoot, ACTIONS_DIR);
  const files = await scanDir(actionsDir, ['.ts', '.tsx', '.js', '.mjs']);
  const scanned = await mapBounded(files, 32, async (file): Promise<ActionModule | null> => {
    const source = await readFile(file, 'utf-8');
    const exports = extractActionExports(source);
    if (exports.length === 0) return null;
    const filePath = relative(projectRoot, file);
    return { filePath, moduleId: actionModuleId(filePath), exports };
  });
  return scanned.filter((a): a is ActionModule => a !== null).sort((a, b) => a.moduleId.localeCompare(b.moduleId));
}

/**
 * Locate `src/middleware.{ts,js,mjs}`.
 *
 * One conventional path, not a scan: middleware is a single project-wide file,
 * and a project with two of them has a question to answer rather than a
 * behaviour to define. The first extension found wins, in the order below.
 */
const MIDDLEWARE_FILENAMES = [
  'src/middleware.ts',
  'src/middleware.js',
  'src/middleware.mjs',
];

async function findMiddlewareFile(projectRoot: string): Promise<string | null> {
  for (const candidate of MIDDLEWARE_FILENAMES) {
    if (existsSync(join(projectRoot, candidate))) return candidate;
  }
  return null;
}

function isPageMode(s: string): s is PageMode {
  return s === 'static' || s === 'server' || s === 'client' || s === 'hybrid';
}
