import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { PageRoute } from './manifest.js';
import { compilePageRoutes, matchPageRoute, type CompiledPageRoute } from './match.js';

export interface StaticPathsResult {
  paths: readonly { params: Record<string, string | number | readonly string[]> }[];
  fallback?: false;
}

export interface RenderPage extends PageRoute {
  /** Only enumerated routes have params. The URL is encoded; the filesystem path is not. */
  params?: Record<string, string>;
  diskPath?: string;
}

function enumeratesPaths(page: PageRoute): boolean {
  return (page.mode === 'static' || page.mode === 'hybrid') && /\/[:*]/.test(page.urlPattern);
}

/** Prefer the same concrete, prerendered file the production static layer
 * serves ahead of SSR. Never execute path enumerators at scan time, or for
 * unambiguous URLs where dev can render a single route directly. */
export async function matchDevPage(
  pages: CompiledPageRoute[] | PageRoute[],
  pathname: string,
  load: (file: string) => Promise<Record<string, unknown>>,
) {
  const compiled = pages.length && 'regex' in pages[0]!
    ? pages as CompiledPageRoute[] : compilePageRoutes(pages as PageRoute[]);
  const first = matchPageRoute(compiled, pathname);
  if (!first || !/\/[:*]/.test(first.page.urlPattern)) return first;
  const matching = compiled.filter(route => matchPageRoute([route], pathname));
  if (matching.length < 2) return first;
  // Compare segment identities, not their spelling. A literal "+" and
  // "%2B" name the same slug; encoded slashes must not become separators.
  let path: string;
  try {
    path = pathname.replace(/\/$/, '').split('/').map(part => encodeURIComponent(decodeURIComponent(part))).join('/');
  } catch {
    return first;
  }
  for (const { page } of matching) {
    if (!enumeratesPaths(page)) continue;
    const { getStaticPaths } = await load(page.filePath);
    if (typeof getStaticPaths !== 'function') continue;
    const result = await getStaticPaths();
    if (!record(result) || !Array.isArray(result.paths)) throw new Error('Invalid getStaticPaths result: ' + page.filePath);
    for (const [index, entry] of result.paths.entries()) {
      const concrete = concretePage(page, entry, index);
      if (concrete.urlPattern === path) return { page, params: concrete.params };
    }
  }
  return matchPageRoute(matching.filter(({ page }) => !enumeratesPaths(page)), pathname);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Params are decoded data, never URL fragments. Refuse ambiguous encodings,
// traversal, Windows path aliases and separators before joining any path.
function segment(value: unknown, label: string): string {
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value);
  if (typeof value !== 'string' || !value || /[\\/%?#:*"<>|\x00-\x1f\x7f]|[. ]$/.test(value)
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(value)) {
    throw new Error(`getStaticPaths: missing or unsafe segment for ${label}.`);
  }
  return value;
}

function concretePage(page: PageRoute, entry: unknown, index: number) {
  const label = `paths[${index}].params`;
  if (!record(entry) || !record(entry.params)) throw new Error(`getStaticPaths: expected ${label}.`);
  const input = entry.params;
  const params: Record<string, string> = Object.create(null);
  const parts = page.urlPattern.slice(1).split('/').flatMap(part => {
    const match = /^([:*])(\w+)(.*)$/.exec(part);
    if (!match) return [segment(part, page.urlPattern)];
    const [, kind, name, suffix] = match;
    const key = `${label}.${name}`;
    const value = Object.hasOwn(input, name) ? input[name] : undefined;
    const pieces = kind === '*' && Array.isArray(value) ? value
      : kind === '*' && typeof value === 'string' ? value.split('/') : [value];
    if (!pieces.length) throw new Error(`getStaticPaths: empty catch-all for ${key}.`);
    const decoded = Array.from(pieces, piece => segment(piece, key));
    params[name] = decoded.join('/');
    if (suffix) decoded[decoded.length - 1] = segment(decoded.at(-1) + suffix, key);
    return decoded;
  });
  for (const name of Object.keys(input)) {
    if (!Object.hasOwn(params, name)) throw new Error(`getStaticPaths: unknown parameter ${label}.${name}.`);
  }
  if (/^(_then|__vura|__tasks|__health|404\.html)$/i.test(parts[0])
    || (parts.length > 1 && parts[0] === 'api') || parts.some(p => /^index\.html$/i.test(p))) {
    throw new Error(`getStaticPaths: reserved output path /${parts.join('/')}.`);
  }
  return { ...page, params, diskPath: '/' + parts.join('/'), urlPattern: '/' + parts.map(encodeURIComponent).join('/') };
}

// The CLI stages a clean tree, but renderStaticPages can also be called
// against an existing output directory. Never follow a symlink underneath it.
function checkOutput(outDir: string, diskPath: string): void {
  let path = outDir;
  for (const part of ['static', ...diskPath.slice(1).split('/'), 'index.html']) {
    path = join(path, part);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink()) throw new Error(`getStaticPaths: refusing to write through symlink ${path}.`);
    if (!stat.isDirectory() || part === 'index.html') throw new Error(`getStaticPaths: output collision at ${path}.`);
  }
}

/** Reserve literal pages first, independent of scanner order. Validate the
 * whole list before a loader runs or a pair of concurrent writes can race. */
export async function planStaticPages(
  pages: PageRoute[],
  load: (file: string) => Promise<{ getStaticPaths?: () => unknown }>,
  outDir: string,
): Promise<RenderPage[]> {
  const key = (path: string) => path.normalize('NFC').toLowerCase();
  const owners = new Map(pages.filter(p => !enumeratesPaths(p)).map(p => [key(p.urlPattern), p.filePath]));
  const planned: RenderPage[] = [];
  for (const page of pages) {
    if (page.mode === 'server') continue;
    if (!enumeratesPaths(page)) {
      planned.push(page);
      continue;
    }
    try {
      const { getStaticPaths } = await load(page.filePath);
      if (getStaticPaths === undefined) {
        console.warn(`[vura] Skipping ${page.filePath} (${page.urlPattern}): export getStaticPaths() or use mode: 'server' for per-request rendering.`);
        continue;
      }
      if (typeof getStaticPaths !== 'function') throw new Error('getStaticPaths must be a function.');
      const result = await getStaticPaths();
      if (!record(result) || !Array.isArray(result.paths)) {
        throw new Error('getStaticPaths must return { paths: [{ params: { ... } }] }.');
      }
      if (result.fallback !== undefined && result.fallback !== false) {
        throw new Error("getStaticPaths supports only fallback: false. Use mode: 'server' for per-request rendering.");
      }
      for (const [index, entry] of result.paths.entries()) {
        const target = concretePage(page, entry, index);
        const path = target.diskPath;
        const owner = owners.get(key(path)) ?? owners.get(key(target.urlPattern));
        if (owner) throw new Error(`getStaticPaths: output collision at ${target.urlPattern} with ${owner}.`);
        owners.set(key(path), page.filePath);
        checkOutput(outDir, path);
        planned.push(target);
      }
    } catch (err) {
      throw new Error(`[vura] ${page.filePath} (${page.urlPattern}) failed to resolve getStaticPaths: ${err instanceof Error ? err.message : err}`, { cause: err });
    }
  }
  return planned;
}

/** The deployment manifest describes files actually produced, never a
 * wildcard that would also claim paths absent from getStaticPaths. */
export function renderedPageRoutes(pages: PageRoute[], rendered: Pick<PageRoute, 'filePath' | 'urlPattern'>[], outDir: string): PageRoute[] {
  if (!pages.some(enumeratesPaths)) return pages;
  const paths = new Map<string, string[]>();
  for (const { filePath, urlPattern } of rendered) {
    const list = paths.get(filePath) ?? [];
    list.push(urlPattern);
    paths.set(filePath, list);
  }
  const publicDir = join(outDir, 'public');
  const hasPublic = existsSync(publicDir);
  return pages.flatMap(page => {
    if (!enumeratesPaths(page)) return [page];
    return (paths.get(page.filePath) ?? []).map(urlPattern => {
      // A public file wins over a generated page on Node and on adapters.
      if (hasPublic) {
        const path = join(publicDir, decodeURIComponent(urlPattern));
        if (lstatSync(path, { throwIfNoEntry: false })?.isFile() || existsSync(join(path, 'index.html'))) {
          throw new Error(`[vura] ${page.filePath}: getStaticPaths output collision at ${urlPattern} with public assets.`);
        }
      }
      return { ...page, urlPattern };
    });
  });
}
