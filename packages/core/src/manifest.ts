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
import { ACTIONS_DIR, actionModuleId, extractActionExports } from './actions-build.js';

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
  const { methods, hasWebsocket } = readRouteExports(source);
  const { kind, config } = readRouteConfig(source, defaultKind);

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
  const config = readPageConfig(source);
  const modeWasDeclared = typeof config.mode === 'string' && isPageMode(config.mode);
  if (modeWasDeclared) {
    mode = config.mode as PageMode;
  }

  // Detect the server-data exports. `loader` is the current one; getServerData
  // is its deprecated predecessor and infers the same mode.
  const code = maskNonCode(source);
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

/**
 * Scan a pages directory for layout files.
 * Returns layout file paths keyed by their directory relative to pagesDir.
 */
async function scanLayouts(
  projectRoot: string,
  dir: string,
  extensions: string[],
  baseDir: string = dir,
): Promise<LayoutRoute[]> {
  const layouts: LayoutRoute[] = [];

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (isMissingDir(err)) return layouts;
    throw err;
  }

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') {
        layouts.push(...await scanLayouts(projectRoot, fullPath, extensions, baseDir));
      }
    } else {
      const ext = entry.name.slice(entry.name.lastIndexOf('.'));
      if (!extensions.includes(ext)) continue;
      const nameWithoutExt = entry.name.slice(0, entry.name.lastIndexOf('.'));
      if (isLayoutFile(nameWithoutExt)) {
        const relDir = relative(baseDir, dir).split(sep).join('/');
        layouts.push({
          filePath: relative(projectRoot, fullPath).split(sep).join('/'),
          dirPattern: relDir || '',
        });
      }
    }
  }

  return layouts;
}

/**
 * Build the layout chain for a given page.
 * Walks up the directory tree from the page's directory to the root,
 * collecting layout files. Returns them outermost-first.
 */
function buildLayoutChain(
  pageRelPath: string,
  layouts: LayoutRoute[],
): string[] {
  const parts = pageRelPath.split('/');
  parts.pop();

  const chain: string[] = [];
  const dirsToCheck: string[] = [''];
  let accumulated = '';
  for (const part of parts) {
    accumulated = accumulated ? `${accumulated}/${part}` : part;
    dirsToCheck.push(accumulated);
  }

  for (const dir of dirsToCheck) {
    const layout = layouts.find(l => l.dirPattern === dir);
    if (layout) {
      chain.push(layout.filePath);
    }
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

  const apiFiles = await scanDir(apiDir, ['.ts', '.js', '.mjs']);
  const api: ApiRoute[] = [];

  for (const file of apiFiles) {
    const source = await readFile(file, 'utf-8');
    const relPath = relative(apiDir, file).split(sep).join('/');
    const { methods, kind, hasWebsocket, config } = extractApiExports(source, routing.defaultKind);

    // Skip files with no HTTP exports, UNLESS it's a hot route with a websocket
    // handler (ws-only hot routes have no HTTP methods but are still valid routes).
    if (methods.length === 0 && !(kind === 'hot' && hasWebsocket)) continue;

    api.push({
      filePath: relative(projectRoot, file).split(sep).join('/'),
      urlPattern: fileToUrlPattern(relPath, '/api'),
      methods,
      kind,
      hasWebsocket,
      config,
    });
  }

  const pageExtensions = ['.tsx', '.jsx', '.ts', '.js'];
  const layouts = await scanLayouts(projectRoot, pagesDir, pageExtensions);

  // Scan pages (excluding layout files)
  const pageFiles = await scanDir(pagesDir, pageExtensions);
  const pages: PageRoute[] = [];

  for (const file of pageFiles) {
    // Skip layout files — they're not routes
    const nameWithoutExt = parsePath(file).name;
    if (isLayoutFile(nameWithoutExt)) continue;

    const source = await readFile(file, 'utf-8');
    const relPath = relative(pagesDir, file).split(sep).join('/');
    const { mode, hasLoader, hasGetServerData, config } = extractPageConfig(source, routing.defaultMode);

    const layoutChain = buildLayoutChain(relPath, layouts);

    pages.push({
      filePath: relative(projectRoot, file).split(sep).join('/'),
      urlPattern: fileToUrlPattern(relPath, ''),
      mode,
      hasLoader,
      hasGetServerData,
      ...(layoutChain.length > 0 ? { layouts: layoutChain } : {}),
      config,
    });
  }

  const middleware = await findMiddlewareFile(projectRoot);
  const actions = await scanActions(projectRoot);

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
 * Scan `src/actions/` for server actions.
 *
 * A file that exports no functions is skipped rather than reported: a module of
 * shared constants living beside the actions is a reasonable thing to write,
 * and it has no endpoints to mount.
 */
async function scanActions(projectRoot: string): Promise<ActionModule[]> {
  const actionsDir = join(projectRoot, ACTIONS_DIR);
  const files = await scanDir(actionsDir, ['.ts', '.tsx', '.js', '.mjs']);
  const actions: ActionModule[] = [];

  for (const file of files) {
    const source = await readFile(file, 'utf-8');
    const exports = extractActionExports(maskNonCode(source));
    if (exports.length === 0) continue;
    const filePath = relative(projectRoot, file);
    actions.push({ filePath, moduleId: actionModuleId(filePath), exports });
  }

  return actions.sort((a, b) => a.moduleId.localeCompare(b.moduleId));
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
