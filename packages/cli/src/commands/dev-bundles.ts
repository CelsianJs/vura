/**
 * The bundles `vura dev` builds without Vite: one server bundle per route,
 * layout, hook, action and middleware module, and one browser bundle per client
 * or hybrid page.
 *
 * Every module of a kind goes through one esbuild call, the way `vura build`
 * batches its outputs. There is no `splitting`, so each entry is still its own
 * self-contained bundle. Each result also lists the source files that bundle
 * was built from (esbuild's metafile), relative to the project root, so the
 * dev server can tell which bundles an edit touches.
 */
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { generateClientPageEntry, vuraActionsStubPlugin, vuraBrowserResolvePlugin } from '@celsian/vura-core';
import type { PageRoute } from '@celsian/vura-core';
import type { BuildContext, BuildResult } from 'esbuild';
import { clientEntriesPlugin, clientEntryPoint, clientEntryText } from './client-entries.js';
import { SERVER_EXTERNALS, devJsxImportSource } from './shared.js';

export interface DevBundle {
  text: string;
  /** Source files the bundle was built from, relative to the project root. */
  inputs: ReadonlySet<string>;
}

const isJsx = (filePath: string) => filePath.endsWith('.tsx') || filePath.endsWith('.jsx');

/** Builds kept alive for reuse. Each holds its inputs' parsed sources. */
const MAX_CONTEXTS = 8;

export interface DevBuildOptions {
  /**
   * Keep the esbuild context for the next build of the same entries, so
   * esbuild parses again only the files that changed. Calls that keep a
   * context must not overlap: the dev server makes them only from its
   * serialized rescan.
   */
  keep?: boolean;
}

export function createDevBundler(projectRoot: string) {
  const outdir = join(projectRoot, 'node_modules', '.then-dev-cache', 'out');
  const metaKey = (file: string) => relative(projectRoot, file).split(sep).join('/');
  // A plugin namespace prefixes the path: the actions stub plugin loads
  // `src/actions/*` as `vura-action-stub:/abs/path`. Strip it so an edit to
  // the action file is seen as an edit to that input.
  const inputPath = (key: string) => {
    const path = /^[\w-]+:(.+)$/.exec(key)?.[1];
    return path !== undefined && isAbsolute(path) ? metaKey(path) : key;
  };

  const contexts = new Map<string, Promise<BuildContext>>();

  async function run(options: Record<string, unknown>, names: string[], keepKey?: string): Promise<DevBundle[]> {
    const esbuild = await import('esbuild');
    const full = { ...options, write: false, metafile: true, absWorkingDir: projectRoot, outdir } as const;
    let result: BuildResult;
    if (keepKey === undefined) {
      result = await esbuild.build(full);
    } else {
      // Least recently used first: re-insert on use, dispose from the front.
      const context = contexts.get(keepKey) ?? esbuild.context(full);
      contexts.delete(keepKey);
      contexts.set(keepKey, context);
      for (const [key, old] of contexts) {
        if (contexts.size <= MAX_CONTEXTS) break;
        contexts.delete(key);
        void old.then((ctx) => ctx.dispose(), () => {});
      }
      result = await context.then(
        (ctx) => ctx.rebuild(),
        (err) => { contexts.delete(keepKey); throw err; },
      );
    }
    const texts = new Map(result.outputFiles!.map((file) => [file.path, file.text]));
    return names.map((name) => {
      const file = join(outdir, name);
      const text = texts.get(file);
      const output = result.metafile!.outputs[metaKey(file)];
      if (text === undefined || !output) throw new Error(`esbuild emitted no bundle named ${name}`);
      return { text, inputs: new Set(Object.keys(output.inputs).map(inputPath)) };
    });
  }

  /**
   * Server bundles for project files, keyed by file path. Modules with JSX get
   * the JSX options and the rest do not, as each did when bundled alone, so
   * that is one call for each group.
   */
  async function server(filePaths: readonly string[], { keep = false }: DevBuildOptions = {}): Promise<Map<string, DevBundle>> {
    const unique = [...new Set(filePaths)];
    const groups = [unique.filter(isJsx), unique.filter((filePath) => !isJsx(filePath))];
    const jsxImportSource = await devJsxImportSource();
    const bundles = new Map<string, DevBundle>();
    for (const [groupIndex, group] of groups.entries()) {
      if (group.length === 0) continue;
      const names = group.map((_, index) => `s${groupIndex}-${index}.mjs`);
      const entryPoints = group.map((filePath, index) => ({ in: resolve(projectRoot, filePath), out: names[index]!.slice(0, -4) }));
      const built = await run({
        entryPoints,
        outExtension: { '.js': '.mjs' },
        bundle: true,
        format: 'esm',
        target: 'es2022',
        platform: 'node',
        external: SERVER_EXTERNALS,
        ...(groupIndex === 0 ? { jsx: 'automatic', jsxImportSource } : {}),
      }, names, keep ? JSON.stringify(['server', groupIndex, group]) : undefined);
      group.forEach((filePath, index) => bundles.set(filePath, built[index]!));
    }
    return bundles;
  }

  /**
   * Browser bundles for client and hybrid pages, keyed by page file path. Each
   * wraps the page in the layouts the dev renderer wraps it in, so hydration
   * walks the tree that is actually in the document.
   */
  async function browser(pages: readonly PageRoute[], { keep = false }: DevBuildOptions = {}): Promise<Map<string, DevBundle>> {
    if (pages.length === 0) return new Map();
    const entries = pages.map((page) => {
      const absPath = resolve(projectRoot, page.filePath);
      return {
        resolveDir: dirname(absPath),
        contents: generateClientPageEntry(`./${basename(absPath)}`, page.mode as 'client' | 'hybrid', {
          dev: true,
          layoutImportSpecifiers: layoutSpecifiers(page),
        }),
      };
    });
    const names = pages.map((_, index) => `b${index}.js`);
    const built = await run({
      entryPoints: entries.map((_, index) => ({ in: clientEntryPoint(index), out: names[index]!.slice(0, -3) })),
      bundle: true,
      format: 'esm',
      target: 'es2022',
      platform: 'browser',
      jsx: 'automatic',
      jsxImportSource: await devJsxImportSource(),
      // Same redirect the production build applies: `@celsian/vura-core` in a
      // browser bundle resolves to the pure client module.
      // The actions stub plugin is what keeps `src/actions/` source out of a
      // browser bundle in dev as well as in a build. Without it `vura dev`
      // would happily bundle a database client into the page and only the
      // production build would catch it.
      plugins: [
        clientEntriesPlugin(entries),
        vuraBrowserResolvePlugin(),
        vuraActionsStubPlugin({ projectRoot }),
      ],
      nodePaths: [join(projectRoot, 'node_modules')],
    }, names, keep ? JSON.stringify(['browser', entries]) : undefined);
    return new Map(pages.map((page, index) => [
      page.filePath,
      { text: clientEntryText(built[index]!.text, index), inputs: built[index]!.inputs },
    ]));
  }

  /** Import specifiers for a page's layouts, relative to the page's directory. */
  function layoutSpecifiers(page: PageRoute): string[] {
    const pageDir = resolve(projectRoot, page.filePath, '..');
    return (page.layouts ?? []).map((layoutPath) => {
      const rel = relative(pageDir, resolve(projectRoot, layoutPath)).replace(/\\/g, '/');
      return rel.startsWith('.') ? rel : `./${rel}`;
    });
  }

  /** Dispose every kept esbuild context. */
  async function dispose(): Promise<void> {
    const kept = [...contexts.values()];
    contexts.clear();
    await Promise.all(kept.map((context) => context.then((ctx) => ctx.dispose(), () => {})));
  }

  return { server, browser, dispose };
}

export type DevBundler = ReturnType<typeof createDevBundler>;
