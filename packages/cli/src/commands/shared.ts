/**
 * Shared helpers for CLI commands that need to load route module files
 * (TypeScript/JSX) at runtime without a full Vite build.
 *
 * Extracted from commands/dev.ts (Task 12) so that the tasks command can reuse
 * the same transpile-then-import flow without duplicating it.
 */

import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Cache-dir relative to the project root — matches where dev.ts wrote its
 * temporary modules so we don't litter multiple cache dirs.
 */
const DEV_CACHE_SUBPATH = join('node_modules', '.then-dev-cache');

/**
 * The framework stays external from dev server bundles, for the same reason it
 * does in a production build: the module is imported into the dev server's own
 * process and rendered by the dev server's `renderToString`. Inlining
 * what-framework gives the page a second copy with its own "currently
 * rendering component" and its own context registry, so every hook it
 * calls reads a registry the renderer never wrote to. That is what made
 * `useLoaderData()` fail in `vura dev` while working in a built app: the
 * page reported "found no loader data" and What warned that useContext had
 * been called outside a render.
 *
 * Safe to mark external here because the output is written to a real file
 * inside the project, so Node resolves these specifiers from the project's
 * own node_modules.
 */
export const SERVER_EXTERNALS = [
  'what-framework',
  'what-framework/*',
  '@celsian/vura-core',
  '@celsian/vura-core/*',
];

let jsxSource: Promise<string> | undefined;

/** `what-framework` when it is installed, else Vura's own JSX runtime. */
export function devJsxImportSource(): Promise<string> {
  return jsxSource ??= import(
    // @ts-ignore — optional peer dep
    'what-framework/jsx-runtime'
  ).then(() => 'what-framework', () => '@celsian/vura-core');
}

/**
 * Transpile a TypeScript/JSX route file via esbuild and import it as an ES
 * module. Each call imports a fresh module instance (see `importBundle`).
 *
 * @param projectRoot  Absolute path to the project root.
 * @param filePath     Path to the route file, relative to `projectRoot`.
 * @returns            The dynamically-imported module record.
 */
export async function importRouteModule(
  projectRoot: string,
  filePath: string,
): Promise<Record<string, unknown>> {
  const { build: esbuild } = await import('esbuild');

  const absPath = resolve(projectRoot, filePath);
  const isPage = filePath.endsWith('.tsx') || filePath.endsWith('.jsx');

  const jsxImportSource = await devJsxImportSource();

  const result = await esbuild({
    entryPoints: [absPath],
    bundle: true,
    format: 'esm',
    target: 'es2022',
    platform: 'node',
    write: false,
    outfile: 'handler.mjs',
    external: SERVER_EXTERNALS,
    ...(isPage ? { jsx: 'automatic', jsxImportSource } : {}),
  });

  return importBundle(projectRoot, filePath, result.outputFiles[0]!.text);
}

let bundleSeq = 0;

/**
 * Write a server bundle of `filePath` to a uniquely named `.mjs` file under the
 * project's node_modules and import it. A new file per call means a fresh
 * module instance, and Node resolves the bundle's external specifiers from the
 * project's own node_modules. The file is removed once imported: Node keeps
 * the module, and resolves later dynamic imports from its URL, not the file.
 */
export async function importBundle(
  projectRoot: string,
  filePath: string,
  text: string,
): Promise<Record<string, unknown>> {
  const tmpDir = join(projectRoot, DEV_CACHE_SUBPATH);
  await mkdir(tmpDir, { recursive: true });

  const hash = Date.now().toString(36) + (bundleSeq++).toString(36);
  const safeName = filePath.replace(/[/\\:]/g, '_');
  const outPath = join(tmpDir, `${safeName}_${hash}.mjs`);
  await writeFile(outPath, text);
  try {
    return (await import(pathToFileURL(outPath).href)) as Record<string, unknown>;
  } finally {
    await rm(outPath, { force: true });
  }
}
