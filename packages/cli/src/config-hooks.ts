import { readFileSync, statSync } from 'node:fs';
import * as nodeModule from 'node:module';
import type { LoadHook, ResolveHook } from 'node:module';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';

function configGraph(entry: string, active: () => boolean) {
  const modules = new Set([entry]);

  function contains(url: string): boolean {
    return active() && modules.has(url);
  }

  return {
    contains,
    add(url: string) {
      if (url.startsWith('file:')) modules.add(url);
    },
    transpile(url: string) {
      if (!contains(url)) return;
      const filename = new URL(url);
      if (!/\.[cm]?ts$/.test(filename.pathname)) return;
      const { code } = transformSync(readFileSync(filename, 'utf8'), {
        loader: 'ts',
        format: 'esm',
        target: 'node20',
        sourcefile: fileURLToPath(filename),
        sourcemap: 'inline',
      });
      return { format: 'module' as const, source: code, shortCircuit: true };
    },
  };
}

// Keep Node's resolver in charge of packages, package exports and exact file
// imports. Older config loading also accepted omitted extensions on local paths.
function relativeSpecifier(specifier: string, parent: string): string {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return specifier;
  const url = new URL(specifier, parent);
  if (statSync(url, { throwIfNoEntry: false })?.isFile()) return specifier;

  const pathname = url.pathname;
  const extensions = ['.ts', '.mts', '.js', '.mjs'];
  const extension = extname(pathname);
  const candidates = extension === '.js'
    ? [pathname.slice(0, -3) + '.ts']
    : extension ? [] : [
      ...extensions.map(ext => pathname + ext),
      ...extensions.map(ext => pathname.replace(/\/?$/, '/index') + ext),
    ];
  for (const candidate of candidates) {
    url.pathname = candidate;
    if (statSync(url, { throwIfNoEntry: false })?.isFile()) return url.href;
  }
  return specifier;
}

export function registerConfigHooks(entry: string) {
  const graph = configGraph(entry, () => true);
  return nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL;
      if (!parent || !graph.contains(parent)) return nextResolve(specifier, context);
      const resolved = nextResolve(relativeSpecifier(specifier, parent), context);
      graph.add(resolved.url);
      return resolved;
    },
    load(url, context, nextLoad) {
      return graph.transpile(url) ?? nextLoad(url, context);
    },
  });
}

// These exports are called on Node 20's loader thread.
let graph: ReturnType<typeof configGraph>;

export function initialize({ url, active }: { url: string; active: Int32Array }): void {
  graph = configGraph(url, () => Atomics.load(active, 0) === 1);
}

export const resolve: ResolveHook = async (specifier, context, nextResolve) => {
  const parent = context.parentURL;
  if (!parent || !graph.contains(parent)) return nextResolve(specifier, context);
  const resolved = await nextResolve(relativeSpecifier(specifier, parent), context);
  graph.add(resolved.url);
  return resolved;
};

export const load: LoadHook = (url, context, nextLoad) => graph.transpile(url) ?? nextLoad(url, context);
