import { readFileSync, statSync } from 'node:fs';
import * as nodeModule from 'node:module';
import type { LoadHook, ResolveHook } from 'node:module';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';

const configLoader = new URL('./config-loader.js', import.meta.url).href;
const configModules = new Set<string>();

function isConfigImport(specifier: string, parent: string | undefined): parent is string {
  if (!parent) return false;
  // Only the CLI's selected TypeScript config can start a graph.
  if (parent === configLoader) return specifier.startsWith('file:') && specifier.endsWith('/vura.config.ts');
  return configModules.has(parent);
}

function transpile(url: string) {
  if (!configModules.has(url)) return;
  const filename = new URL(url);
  if (filename.pathname.endsWith('.cts')) {
    throw new Error(`Cannot load CommonJS TypeScript config helper ${fileURLToPath(filename)}. Use an ES module (.ts or .mts) or compile it to .cjs.`);
  }
  if (!/\.m?ts$/.test(filename.pathname)) return;
  const { code } = transformSync(readFileSync(filename, 'utf8'), {
    loader: 'ts',
    target: 'node20',
    tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
    sourcefile: fileURLToPath(filename),
    sourcemap: 'inline',
  });
  return { format: 'module' as const, source: code, shortCircuit: true };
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

export function registerConfigHooks(): void {
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL;
      if (context.conditions.includes('require') || !isConfigImport(specifier, parent)) return nextResolve(specifier, context);
      const resolved = nextResolve(relativeSpecifier(specifier, parent), context);
      if (resolved.url.startsWith('file:')) configModules.add(resolved.url);
      return resolved;
    },
    load(url, context, nextLoad) {
      return transpile(url) ?? nextLoad(url, context);
    },
  });
}

// The legacy startup loader signals readiness on the main thread.
export const globalPreload = typeof nodeModule.register === 'function'
  ? undefined
  : () => "globalThis[Symbol.for('vura.config-loader')] = true";

// Node calls these exports on its async loader thread.
export const resolve: ResolveHook = async (specifier, context, nextResolve) => {
  const parent = context.parentURL;
  if (!isConfigImport(specifier, parent)) return nextResolve(specifier, context);
  const resolved = await nextResolve(relativeSpecifier(specifier, parent), context);
  if (resolved.url.startsWith('file:')) configModules.add(resolved.url);
  return resolved;
};

export const load: LoadHook = (url, context, nextLoad) => transpile(url) ?? nextLoad(url, context);
