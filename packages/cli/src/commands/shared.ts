/**
 * Helpers shared by CLI commands: loading route modules (TypeScript/JSX) at
 * runtime without a full build, for `vura dev` and `vura tasks`, and reading
 * `.env` files, for `vura dev` and `vura admin`.
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { NODE_REQUIRE_BANNER, nodeBuiltinsPlugin } from '@celsian/vura-core/build';

/**
 * Where dev bundles are written, relative to the project root: inside the
 * project's node_modules, so Node resolves their external imports from the
 * project (see `importBundle`). dev-bundles.ts writes to `out/` below it.
 */
export const DEV_CACHE_SUBPATH = join('node_modules', '.then-dev-cache');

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
    plugins: [nodeBuiltinsPlugin()],
    banner: { js: NODE_REQUIRE_BANNER },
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

/** Whether an fs error means the path, or a folder on it, is not there. */
export function isMissingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** `KEY=value` lines of an env file; blank lines, comments and lines without a key are skipped. */
export function parseEnvFile(content: string): Array<{ key: string; value: string }> {
  const vars: Array<{ key: string; value: string }> = [];
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      const key = trimmed.slice(0, eqIdx).trim();
      let value = trimmed.slice(eqIdx + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      vars.push({ key, value });
    }
  }
  return vars;
}

/**
 * Loads `.env.local`, `.env.{NODE_ENV}` and `.env` into `env`, in that order
 * of precedence, without overriding a variable that is already set. A missing
 * file is skipped; a file that exists and cannot be read is an error.
 */
export async function loadEnvFiles(projectRoot: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  for (const envFile of ['.env.local', `.env.${env.NODE_ENV || 'development'}`, '.env']) {
    let content: string;
    try {
      content = await readFile(join(projectRoot, envFile), 'utf-8');
    } catch (err) {
      if (isMissingPath(err)) continue;
      throw err;
    }
    for (const { key, value } of parseEnvFile(content)) {
      if (env[key] === undefined) env[key] = value;
    }
  }
}
