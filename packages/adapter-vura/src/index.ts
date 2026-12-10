/**
 * @celsian/vura-adapter-vura
 *
 * Adapts Vura build output for deployment on Vura.io.
 *
 * This adapter runs after `vura build` and:
 *   1. Packages the build output (plus runtime dependencies when required)
 *   2. Uploads it to the Vura API
 *   3. Streams deployment logs back to the terminal
 *
 * Usage in vura.config.ts:
 * ```ts
 * import { defineConfig } from '@celsian/vura-core';
 * import { vuraAdapter } from '@celsian/vura-adapter-vura';
 *
 * export default defineConfig({
 *   adapter: vuraAdapter({ team: 'my-team' }),
 * });
 * ```
 */

import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir, tmpdir } from 'node:os';
import type { VuraAdapter, AdapterBuildContext } from '@celsian/vura-core';

const execFileAsync = promisify(execFile);

const VURA_API_URL = 'https://api.vura.io';

// ─── Types ───

export interface VuraAdapterOptions {
  /** Vura API token (default: from ~/.vura/credentials) */
  token?: string;
  /** Team slug */
  team?: string;
  /** Project ID (default: from .vura/project.json) */
  projectId?: string;
  /** API base URL (default: https://api.vura.io) */
  apiUrl?: string;
  /** Deploy to production (default: false = preview) */
  production?: boolean;
}

interface VuraCredentials {
  token: string;
  email: string;
}

interface VuraProjectLink {
  projectId: string;
  teamId: string;
  teamSlug: string;
}

/**
 * Options for {@link deployToVura} — the reusable, network-only deploy flow
 * shared by this adapter's `buildEnd` hook and the `vura deploy` CLI command.
 */
export interface DeployToVuraOptions {
  /** Directory containing the built artifacts, usually `dist/`. */
  distDir: string;
  /**
   * Project root containing the build directory, package.json, and node_modules/. Required
   * when the platform runs part of the build on the hot server: a Dedicated API route or
   * task, a server page or server actions no Worker function serves, or API routes behind
   * middleware that cannot run in a Worker. Hybrid pages are prerendered and never need it.
   */
  projectRoot?: string;
  /** Vura API base URL (e.g. https://api.vura.io). */
  apiUrl: string;
  /** Bearer token for the Vura API. */
  token: string;
  /** Target project id. */
  projectId: string;
  /** Deploy to production rather than a preview (default: false). */
  production?: boolean;
  /**
   * @deprecated The validated dist/manifest.json is authoritative. This field
   * remains accepted for source compatibility but cannot replace the artifact.
   */
  manifest?: unknown;
  /** Git metadata to attach to the upload. */
  gitInfo?: { ref?: string; sha?: string; message?: string };
  pollIntervalMs?: number;
  maxPolls?: number;
  /** Receives human-readable progress + log lines (default: stdout). */
  logger?: (line: string) => void;
}

export interface DeployToVuraResult {
  deploymentId: string;
  url: string;
  status: string;
}

// ─── Adapter Factory ───

/**
 * Create a Vura adapter for Vura.io deployment.
 */
export function vuraAdapter(options: VuraAdapterOptions = {}): VuraAdapter {
  return {
    name: 'vura',

    async buildEnd(ctx: AdapterBuildContext): Promise<void> {
      const apiUrl = options.apiUrl || VURA_API_URL;

      // 1. Resolve authentication
      const token = await resolveToken(options);
      if (!token) {
        throw new Error('[vura] Not authenticated. Run `vura login` first.');
      }

      // 2. Resolve project
      const projectId = await resolveProjectId(options, ctx.projectRoot);
      if (!projectId) {
        throw new Error('[vura] Project not linked. Set VURA_PROJECT_ID, or run `vura projects create <name>` in this directory.');
      }

      // 3. Get git info
      const gitInfo = await getGitInfo(ctx.projectRoot);

      // 4-6. Package, upload, and stream logs via the shared deploy flow.
      let result: DeployToVuraResult;
      try {
        result = await deployToVura({
          distDir: ctx.outDir,
          projectRoot: ctx.projectRoot,
          apiUrl,
          token,
          projectId,
          production: options.production,
          manifest: ctx.manifest,
          gitInfo,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`[vura] Deployment failed: ${message}`, { cause: err });
      }

      // 7. Print result
      console.log('');
      if (options.production) {
        console.log(`\x1b[32m[vura] Production deployment ready!\x1b[0m`);
      } else {
        console.log(`\x1b[32m[vura] Preview deployment ready!\x1b[0m`);
      }
      console.log(`\x1b[36m[vura]\x1b[0m URL: ${result.url}`);
    },
  };
}

// ─── Helpers ───

async function resolveToken(options: VuraAdapterOptions): Promise<string | null> {
  if (options.token) return options.token;

  // Check environment variable
  if (process.env.VURA_TOKEN) return process.env.VURA_TOKEN;

  // Read from ~/.vura/credentials
  try {
    const credPath = join(homedir(), '.vura', 'credentials');
    const raw = await readFile(credPath, 'utf-8');
    const creds: VuraCredentials = JSON.parse(raw);
    return creds.token;
  } catch (err) {
    warnUnreadable('~/.vura/credentials', err);
    return null;
  }
}

/** A missing file means "not set"; a file that is there but unreadable is worth a word. */
function warnUnreadable(file: string, err: unknown): void {
  if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return;
  console.warn(`[vura] ignoring ${file}: ${err instanceof Error ? err.message : String(err)}`);
}

async function resolveProjectId(options: VuraAdapterOptions, projectRoot: string): Promise<string | null> {
  if (options.projectId) return options.projectId;

  // Check environment variable
  if (process.env.VURA_PROJECT_ID) return process.env.VURA_PROJECT_ID;

  // Read from .vura/project.json
  try {
    const linkPath = join(projectRoot, '.vura', 'project.json');
    const raw = await readFile(linkPath, 'utf-8');
    const link: VuraProjectLink = JSON.parse(raw);
    return link.projectId;
  } catch (err) {
    warnUnreadable('.vura/project.json', err);
    return null;
  }
}

async function getGitInfo(projectRoot: string): Promise<{ ref?: string; sha?: string; message?: string }> {
  try {
    const [refResult, shaResult, messageResult] = await Promise.all([
      execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: projectRoot }),
      execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: projectRoot }),
      execFileAsync('git', ['log', '-1', '--pretty=%B'], { cwd: projectRoot }),
    ]);
    return {
      ref: refResult.stdout.trim(),
      sha: shaResult.stdout.trim(),
      message: messageResult.stdout.trim().slice(0, 200), // Truncate long messages
    };
  } catch {
    return {}; // not a git checkout, or no git: the deploy carries no commit info
  }
}

export async function createTarball(
  sourceDir: string,
  outputPath: string,
  entries: string[] = ['.'],
): Promise<void> {
  for (const entry of entries) {
    const normalized = normalize(entry);
    if (
      entry.startsWith('-')
      || isAbsolute(entry)
      || normalized === '..'
      || normalized.startsWith(`..${sep}`)
    ) {
      throw new Error(`Refusing unsafe tar entry: ${entry}`);
    }
  }

  // Use the system tar command for reliability. Write outside sourceDir first so
  // GNU tar on Linux does not warn/fail when the destination path is inside the
  // directory being archived.
  const tempDir = await mkdtemp(join(tmpdir(), 'vura-tarball-out-'));
  const tempOutputPath = join(tempDir, basename(outputPath));
  try {
    await execFileAsync('tar', [
      '-czf',
      tempOutputPath,
      '-C',
      sourceDir,
      '--',
      ...entries,
    ]);
    await rename(tempOutputPath, outputPath);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

function assertInsideBoundary(boundary: string, candidate: string, label: string): void {
  const rel = relative(boundary, candidate);
  if (rel !== '' && (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))) {
    throw new Error(
      `Refusing to package ${label} symlink outside its allowed deploy tree: ${candidate}`,
    );
  }
}

async function copyPortableEntry(
  source: string,
  destination: string,
  boundary: string,
  label: string,
  ancestry: Set<string>,
): Promise<void> {
  const entry = await lstat(source);
  if (entry.isSymbolicLink()) {
    const target = await realpath(source);
    assertInsideBoundary(boundary, target, label);
    await copyPortableEntry(target, destination, boundary, label, ancestry);
    return;
  }

  const resolvedSource = await realpath(source);
  assertInsideBoundary(boundary, resolvedSource, label);

  if (entry.isDirectory()) {
    // Dependency graphs can contain cycles (A -> B -> A). Omitting the nested
    // duplicate lets Node continue resolution at an ancestor node_modules
    // while keeping the staged tree finite.
    if (ancestry.has(resolvedSource)) return;
    ancestry.add(resolvedSource);
    try {
      await mkdir(destination, { recursive: true });
      for (const child of await readdir(source)) {
        await copyPortableEntry(
          join(source, child),
          join(destination, child),
          boundary,
          label,
          ancestry,
        );
      }
      await chmod(destination, entry.mode & 0o777);
    } finally {
      ancestry.delete(resolvedSource);
    }
    return;
  }

  if (entry.isFile()) {
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(source, destination);
    await chmod(destination, entry.mode & 0o777);
    return;
  }

  throw new Error(`Refusing unsupported dependency entry: ${source}`);
}

type PackageDependencyMetadata = {
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
  peerDependencies?: Record<string, unknown>;
};

function dependencyNames(
  metadata: PackageDependencyMetadata,
  fields: Array<keyof PackageDependencyMetadata>,
): Set<string> {
  return new Set(fields.flatMap((field) => Object.keys(metadata[field] ?? {})));
}

async function readPackageMetadata(path: string): Promise<PackageDependencyMetadata> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new Error(`Unable to read deploy package metadata at ${path}`, { cause: error });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Deploy package metadata must be a JSON object: ${path}`);
  }
  return parsed as PackageDependencyMetadata;
}

async function copyVisibleDependency(
  modulesRoot: string,
  stagedModules: string,
  dependencyName: string,
  devOnlyDependencies: Set<string>,
): Promise<void> {
  if (devOnlyDependencies.has(dependencyName)) return;
  await copyPortableEntry(
    join(modulesRoot, ...dependencyName.split('/')),
    join(stagedModules, ...dependencyName.split('/')),
    modulesRoot,
    'dependency',
    new Set(),
  );
}

async function createProjectContextTarball(projectRoot: string, distDir: string, outputPath: string): Promise<void> {
  const root = await realpath(projectRoot);
  const distRoot = await realpath(distDir);
  const modulesRoot = await realpath(join(root, 'node_modules'));
  assertInsideBoundary(root, distRoot, 'dist');
  if (distRoot === root) throw new Error('Refusing to package the project root as build output.');
  assertInsideBoundary(root, modulesRoot, 'node_modules');

  const packageJsonPath = join(root, 'package.json');
  const packageJson = await lstat(packageJsonPath);
  if (!packageJson.isFile()) {
    throw new Error('Refusing to package package.json unless it is an ordinary file.');
  }

  const rootMetadata = await readPackageMetadata(packageJsonPath);

  const stagingRoot = await mkdtemp(join(tmpdir(), 'vura-portable-context-'));
  try {
    await copyPortableEntry(distRoot, join(stagingRoot, 'dist'), distRoot, 'dist', new Set());
    await copyFile(packageJsonPath, join(stagingRoot, 'package.json'));
    await chmod(join(stagingRoot, 'package.json'), packageJson.mode & 0o777);

    const stagedDistPackageJson = join(stagingRoot, 'dist', 'package.json');
    let distMetadata: PackageDependencyMetadata = {};
    try {
      const distPackageJson = await lstat(stagedDistPackageJson);
      if (!distPackageJson.isFile()) {
        throw new Error('Refusing deploy dist/package.json unless it is an ordinary file.');
      }
      distMetadata = await readPackageMetadata(stagedDistPackageJson);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }

    const runtimeDependencies = new Set([
      ...dependencyNames(rootMetadata, ['dependencies', 'optionalDependencies', 'peerDependencies']),
      ...dependencyNames(distMetadata, ['dependencies', 'optionalDependencies', 'peerDependencies']),
    ]);
    const devOnlyDependencies = new Set(
      [...dependencyNames(rootMetadata, ['devDependencies'])]
        .filter((name) => !runtimeDependencies.has(name)),
    );

    const stagedModules = join(stagingRoot, 'node_modules');
    await mkdir(stagedModules, { recursive: true });
    for (const child of await readdir(modulesRoot)) {
      // Package-manager stores, bins, and caches are implementation details.
      if (child.startsWith('.')) continue;

      if (child.startsWith('@')) {
        for (const scopedChild of await readdir(join(modulesRoot, child))) {
          await copyVisibleDependency(
            modulesRoot,
            stagedModules,
            `${child}/${scopedChild}`,
            devOnlyDependencies,
          );
        }
        continue;
      }

      await copyVisibleDependency(
        modulesRoot,
        stagedModules,
        child,
        devOnlyDependencies,
      );
    }

    await createTarball(stagingRoot, outputPath, ['dist', 'package.json', 'node_modules']);
  } finally {
    await rm(stagingRoot, { recursive: true, force: true });
  }
}

type DeployRouteConfig = Record<string, unknown> & {
  compute?: { class?: 'function' | 'dedicated' } & Record<string, unknown>;
};

type DeployFunction = {
  name: string;
  kind: 'pages' | 'actions' | 'middleware';
  routes: Array<{ pattern: string }>;
};

type DeployManifest = {
  api: Array<{
    kind: 'serverless' | 'hot' | 'task';
    urlPattern?: string;
    hasWebsocket?: boolean;
    config?: DeployRouteConfig;
  }>;
  pages: Array<{ mode: 'static' | 'server' | 'client' | 'hybrid'; urlPattern?: string }>;
  middleware?: string;
  actions?: unknown[];
  functions?: DeployFunction[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalidManifest(manifestPath: string, detail: string): Error {
  return new Error(
    `Build manifest at ${manifestPath} is invalid (${detail}). ` +
    'Run `vura build` again before deploying.',
  );
}

function assertDeployManifest(
  value: unknown,
  manifestPath = 'dist/manifest.json',
): asserts value is DeployManifest {
  if (!isRecord(value)) throw invalidManifest(manifestPath, 'expected a JSON object');
  if (!Array.isArray(value.api)) throw invalidManifest(manifestPath, 'api must be an array');
  if (!Array.isArray(value.pages)) throw invalidManifest(manifestPath, 'pages must be an array');

  for (const [index, route] of value.api.entries()) {
    if (!isRecord(route)) throw invalidManifest(manifestPath, `api[${index}] must be an object`);
    if (!['serverless', 'hot', 'task'].includes(String(route.kind))) {
      throw invalidManifest(manifestPath, `api[${index}].kind is missing or unsupported`);
    }
    if (route.urlPattern !== undefined && typeof route.urlPattern !== 'string') {
      throw invalidManifest(manifestPath, `api[${index}].urlPattern must be a string`);
    }
    if (route.hasWebsocket !== undefined && typeof route.hasWebsocket !== 'boolean') {
      throw invalidManifest(manifestPath, `api[${index}].hasWebsocket must be a boolean`);
    }
    if (route.config !== undefined && !isRecord(route.config)) {
      throw invalidManifest(manifestPath, `api[${index}].config must be an object`);
    }
    const compute = isRecord(route.config) ? route.config.compute : undefined;
    if (compute !== undefined && !isRecord(compute)) {
      throw invalidManifest(manifestPath, `api[${index}].config.compute must be an object`);
    }
    if (
      isRecord(compute)
      && compute.class !== undefined
      && compute.class !== 'function'
      && compute.class !== 'dedicated'
    ) {
      throw invalidManifest(
        manifestPath,
        `api[${index}].config.compute.class must be function or dedicated`,
      );
    }
  }

  for (const [index, page] of value.pages.entries()) {
    if (!isRecord(page)) throw invalidManifest(manifestPath, `pages[${index}] must be an object`);
    if (!['static', 'server', 'client', 'hybrid'].includes(String(page.mode))) {
      throw invalidManifest(manifestPath, `pages[${index}].mode is missing or unsupported`);
    }
    if (page.urlPattern !== undefined && typeof page.urlPattern !== 'string') {
      throw invalidManifest(manifestPath, `pages[${index}].urlPattern must be a string`);
    }
  }

  if (value.middleware !== undefined && typeof value.middleware !== 'string') {
    throw invalidManifest(manifestPath, 'middleware must be a string');
  }
  if (value.actions !== undefined && !Array.isArray(value.actions)) {
    throw invalidManifest(manifestPath, 'actions must be an array');
  }
  // Only the shape placement reads. `vura build` validates the rest of the
  // function table, and the platform checks it again on upload.
  if (value.functions !== undefined) {
    if (!Array.isArray(value.functions)) throw invalidManifest(manifestPath, 'functions must be an array');
    for (const [index, fn] of value.functions.entries()) {
      if (!isRecord(fn) || typeof fn.name !== 'string') {
        throw invalidManifest(manifestPath, `functions[${index}] must be an object with a name`);
      }
      if (!['pages', 'actions', 'middleware'].includes(String(fn.kind))) {
        throw invalidManifest(manifestPath, `functions[${index}].kind must be pages, actions or middleware`);
      }
      if (!Array.isArray(fn.routes) || fn.routes.some((route) => !isRecord(route) || typeof route.pattern !== 'string')) {
        throw invalidManifest(manifestPath, `functions[${index}].routes must list route patterns`);
      }
    }
  }
}

/*
 * Hot server placement. A port of the platform's deploy rules, so a deploy
 * carries node_modules exactly when the platform will run something on the
 * hot server (Node) and needs them to build its image.
 *
 * Source: vura-platform packages/shared/src/utils/vura-placement.ts,
 * `deployHotServerPlacements(manifest, 'cloudflare')` (vura-platform #418).
 * That module mirrors this repo's contract (`resolvePagePlacement`,
 * `resolveMiddlewarePlacement`, `ACTION_ENDPOINT`); test/deploy.test.ts holds
 * this port equal to the contract on the same manifests. It is a port, not a
 * copy: the platform module also sizes Function memory, places Workers on its
 * retired Fly backend, and validates the function table in full, none of
 * which decides whether a deploy needs node_modules. If the platform changes
 * where it runs a route or page, change it here too.
 *
 * Kept inline rather than imported from @celsian/vura-contract so the adapter
 * takes no new dependency.
 */

/** The one path server actions answer on, on every target (contract ACTION_ENDPOINT). */
const ACTION_ENDPOINT = '/__vura/action';

/**
 * Why the hot server runs a route or page:
 * - `dedicated-route`: an API route or task that asks for Dedicated compute.
 * - `middleware`: an API route the platform moves there because the
 *   middleware cannot run in a Worker, so the build's API Workers answer 503.
 * - `server-page`: a server page the build's pages Worker does not serve.
 * - `server-actions`: /__vura/action, when no actions Worker serves it.
 */
type HotServerReason = 'dedicated-route' | 'middleware' | 'server-page' | 'server-actions';
type HotServerPlacement = { path: string; reason: HotServerReason };

function trimmedLower(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.toLowerCase() : null;
}

/** The platform's `resolveComputeIntent(route).effectiveClass === 'dedicated'`. */
function routeIsDedicated(route: DeployManifest['api'][number]): boolean {
  const config = route.config ?? {};
  const compute = isRecord(config.compute) ? config.compute : {};
  const requested = trimmedLower(compute.class ?? config.computeClass ?? config.runtimeClass);
  const legacyHot = config.hot === true
    || ['runtime', 'placement', 'target'].some((key) => trimmedLower(config[key]) === 'hot');
  return requested === 'dedicated'
    || route.kind === 'hot'
    || route.hasWebsocket === true
    || (route.kind === 'task' && legacyHot);
}

/** The contract's `resolveMiddlewarePlacement`. */
function middlewarePlacement(manifest: DeployManifest): 'none' | 'function' | 'dedicated' | 'legacy' {
  if (!manifest.middleware) return 'none';
  if (manifest.functions === undefined) return 'legacy';
  return manifest.functions.some((fn) => fn.kind === 'middleware') ? 'function' : 'dedicated';
}

/**
 * Everything a deploy of this build runs on the hot server, in manifest
 * order. Empty means the platform runs it all on Workers and static storage,
 * so the upload is dist alone. Hybrid pages are prerendered files and never
 * need the hot server.
 */
function hotServerPlacements(manifest: DeployManifest): HotServerPlacement[] {
  const placements: HotServerPlacement[] = [];
  const middlewareOnHotServer = middlewarePlacement(manifest) === 'dedicated';

  for (const [index, route] of manifest.api.entries()) {
    const path = route.urlPattern ?? `api[${index}]`;
    if (routeIsDedicated(route)) {
      placements.push({ path, reason: 'dedicated-route' });
    } else if (middlewareOnHotServer && route.kind === 'serverless') {
      placements.push({ path, reason: 'middleware' });
    }
  }

  // Server pages: the pages Worker serves the ones it lists, and the hot
  // server the rest, as before the function table existed.
  const pagesFunction = manifest.functions?.find((fn) => fn.kind === 'pages');
  let serverPageOnHotServer = false;
  for (const [index, page] of manifest.pages.entries()) {
    if (page.mode !== 'server') continue;
    const inWorker = page.urlPattern !== undefined
      && pagesFunction?.routes.some((route) => route.pattern === page.urlPattern) === true;
    if (inWorker) continue;
    serverPageOnHotServer = true;
    placements.push({ path: page.urlPattern ?? `pages[${index}]`, reason: 'server-page' });
  }

  if (Array.isArray(manifest.actions) && manifest.actions.length > 0) {
    const actionsInWorker = manifest.functions?.some((fn) => fn.kind === 'actions') === true;
    // A build with the table keeps actions it could not emit on the hot
    // server. Before the table, actions ran only on the hot server, and the
    // platform routes them there only when the deploy has one anyway.
    const onHotServer = !actionsInWorker && (
      manifest.functions !== undefined
      || manifest.api.some(routeIsDedicated)
      || serverPageOnHotServer
    );
    if (onHotServer) placements.push({ path: ACTION_ENDPOINT, reason: 'server-actions' });
  }

  return placements;
}

const HOT_SERVER_LABELS: Record<HotServerReason, string> = {
  'dedicated-route': 'dedicated route',
  middleware: 'API route behind middleware that cannot run in a Worker',
  'server-page': 'server page',
  'server-actions': 'server actions',
};
const MAX_LISTED_PLACEMENTS = 8;

/** Offered with every refusal below: the platform builds the project itself. */
const BUILD_ON_PLATFORM = 'build on the platform with `vura-platform deploy --git`';

/**
 * Builds a refusal for a deploy that runs part of the build on the hot server
 * and lacks something that server's image is built from. Worded as
 * vura-platform's CLI words its own (vura-platform #418): what the deploy
 * needs, each path that runs there and why, then how to deploy it.
 */
type HotServerRefusal = (needs: string, advice: string) => Error;

function hotServerRefusal(manifest: DeployManifest, placements: HotServerPlacement[]): HotServerRefusal {
  const listed = placements
    .slice(0, MAX_LISTED_PLACEMENTS)
    .map((entry) => `${entry.path} (${HOT_SERVER_LABELS[entry.reason]})`)
    .join(', ')
    + (placements.length > MAX_LISTED_PLACEMENTS ? `, and ${placements.length - MAX_LISTED_PLACEMENTS} more` : '');
  const serverPages = placements.some((entry) => entry.reason === 'server-page');
  const serverActions = placements.some((entry) => entry.reason === 'server-actions');
  let why = '';
  if (manifest.functions === undefined && (serverPages || serverActions)) {
    why = 'This build has no Worker function table, so every server page and server action runs there. ' +
      'Vura 0.12 and later build them as Workers, unless build: { workerFunctions: false } is set. ';
  } else {
    if (serverPages) {
      why += 'A server page runs there when it asks for dedicated compute, when it needs something a Worker lacks, ' +
        'or when the middleware cannot run in a Worker. ';
    }
    if (serverActions) why += 'The server actions run there when the build could not write them as a Worker. ';
  }
  return (needs, advice) => new Error(
    `This build runs these on the hot server, so Vura needs ${needs}: ${listed}. ${why}${advice}`,
  );
}

async function readBuiltManifest(distDir: string): Promise<DeployManifest> {
  const manifestPath = join(distDir, 'manifest.json');
  let raw: string;
  try {
    raw = await readFile(manifestPath, 'utf8');
  } catch {
    throw new Error(
      `Build manifest is missing at ${manifestPath}. ` +
      'Run `vura build` again before deploying.',
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalidManifest(manifestPath, 'malformed JSON');
  }
  assertDeployManifest(parsed, manifestPath);
  return parsed;
}

/**
 * The hot server's image is built from the project, so a deploy that runs
 * anything there uploads dist, package.json and node_modules from the
 * project root.
 */
async function assertProjectContext(projectRoot: string, distDir: string, refuse: HotServerRefusal): Promise<void> {
  const root = resolve(projectRoot);
  const built = resolve(distDir);
  if (dirname(built) !== root) {
    throw refuse(
      'the build output directly under the project root',
      `Received build output at ${distDir}. Build into a directory in the project root, or ${BUILD_ON_PLATFORM}.`,
    );
  }

  const packageJson = await stat(join(root, 'package.json')).catch(() => null);
  if (!packageJson?.isFile()) {
    throw refuse(
      'package.json in the project root',
      `Deploy from the project root, or ${BUILD_ON_PLATFORM}.`,
    );
  }

  const nodeModules = await stat(join(root, 'node_modules')).catch(() => null);
  if (!nodeModules?.isDirectory()) {
    throw refuse(
      'node_modules in the project root',
      `Run your package install before deploying, or ${BUILD_ON_PLATFORM}.`,
    );
  }
}

/**
 * Package the build output, upload it to the Vura API, stream build logs, and
 * resolve once the deployment is ready.
 *
 * This is the reusable core of the deploy flow — it performs no `process.exit`
 * and writes nothing to disk outside a temp tarball, so it can be driven from
 * both this adapter's `buildEnd` hook and the `vura deploy` CLI command.
 *
 * @throws if the create request fails, the deployment ends in `failed`
 *   (rejects with `meta.build_error` when present) or `cancelled`, or polling
 *   times out before reaching a terminal state.
 */
export async function deployToVura(options: DeployToVuraOptions): Promise<DeployToVuraResult> {
  const {
    distDir,
    projectRoot,
    apiUrl,
    token,
    projectId,
    production = false,
    gitInfo = {},
    pollIntervalMs = 3000,
    maxPolls = 400,
    logger = (line: string) => process.stdout.write(line),
  } = options;

  // The on-disk artifact is authoritative. Never fall back to a supplied
  // in-memory manifest: a missing or stale build cannot be classified safely.
  const manifest = await readBuiltManifest(distDir);
  const hotServer = hotServerPlacements(manifest);

  // 1. Create a lean dist-only archive when the platform runs everything on
  // Workers and static storage. A deploy that runs anything on the hot server
  // needs the runtime dependency tree as a Docker context. Tar intentionally
  // does not receive -h/--dereference: arbitrary dependency symlinks must
  // never cause files outside the project to be copied into the upload.
  logger('\x1b[36m[vura]\x1b[0m Packaging build artifacts...\n');
  const tempDir = await mkdtemp(join(tmpdir(), 'vura-deploy-artifact-'));
  const tarballPath = join(tempDir, 'vura-deploy.tar.gz');
  try {
    if (hotServer.length > 0) {
      const refuse = hotServerRefusal(manifest, hotServer);
      if (!projectRoot) {
        // Only a caller from before projectRoot existed leaves it out.
        throw refuse(
          'a projectRoot deploy context',
          `Upgrade the Vura CLI or adapter and deploy again, or ${BUILD_ON_PLATFORM}.`,
        );
      }
      await assertProjectContext(projectRoot, distDir, refuse);
      await createProjectContextTarball(projectRoot, distDir, tarballPath);
    } else {
      await createTarball(distDir, tarballPath);
    }

    const tarballStat = await stat(tarballPath);
    const sizeMB = (tarballStat.size / 1024 / 1024).toFixed(2);
    logger(`\x1b[36m[vura]\x1b[0m Artifact size: ${sizeMB} MB\n`);

    // 2. Upload to the Vura API.
    logger('\x1b[36m[vura]\x1b[0m Uploading to Vura...\n');
    const formData = new FormData();
    const tarballBuffer = await readFile(tarballPath);
    const blob = new Blob([tarballBuffer], { type: 'application/gzip' });
    formData.append('artifact', blob, 'dist.tar.gz');
    formData.append('manifest', JSON.stringify(manifest));
    if (gitInfo.ref) formData.append('gitRef', gitInfo.ref);
    if (gitInfo.sha) formData.append('gitSha', gitInfo.sha);
    if (gitInfo.message) formData.append('commitMessage', gitInfo.message);
    if (production) formData.append('production', 'true');

    const createRes = await fetch(`${apiUrl}/v1/projects/${projectId}/deployments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });

    if (!createRes.ok) {
      const err: unknown = await createRes.json().catch(() => null);
      const message = apiErrorMessage(err) || 'Upload failed';
      throw new Error(presentDeploymentLog(String(message)));
    }

    const created = (await createRes.json()) as { data: { id: string; url: string; status: string } };
    const deploymentId = created.data.id;
    // Older API versions returned a bare host; newer ones a full https:// URL.
    // Normalize so callers can print it verbatim (no `https://https://`).
    const deploymentUrl = created.data.url.startsWith('http')
      ? created.data.url
      : `https://${created.data.url}`;

    logger(`\x1b[36m[vura]\x1b[0m Deployment created: ${deploymentId.slice(0, 8)}\n`);

    // 3. Poll for status + stream logs.
    logger('\x1b[36m[vura]\x1b[0m Streaming build logs...\n\n');
    const status = await pollDeployment(apiUrl, deploymentId, token, { pollIntervalMs, maxPolls, logger });

    return { deploymentId, url: deploymentUrl, status };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

interface DeploymentRecord {
  status: string;
  meta?: { build_error?: string };
}

function retryAfterMs(response: Response): number {
  const raw = response.headers?.get?.('retry-after');
  if (!raw) return 0;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(raw);
  return Number.isNaN(date) ? 0 : Math.max(0, date - Date.now());
}

function presentDeploymentLog(value: string): string {
  return value
    .replace(/registry\.fly\.io\/[A-Za-z0-9._/:@-]+/gi, 'managed-runtime-image')
    .replace(/(?:[A-Za-z0-9-]+\.)*fly\.dev\b/gi, 'managed-runtime-domain')
    .replace(/(?:[A-Za-z0-9-]+\.)*fly\.io\b/gi, 'runtime-provider')
    .replace(/\bflyctl\b/gi, 'runtime-cli')
    .replace(/\bfly(?:\.[A-Za-z0-9_-]+)?\.toml\b/gi, 'runtime-config')
    .replace(/\bFLY(?:CTL)?_[A-Z0-9_]+\b/gi, 'RUNTIME_PROVIDER_SETTING')
    .replace(/\[deploy:hot-image\]/gi, '[deploy:runtime-image]')
    .replace(/hot server image/gi, 'runtime image')
    .replace(/Fly app/gi, 'runtime target')
    .replace(/Fly Machines/gi, 'runtime provider')
    .replace(/\bFly\b/gi, 'runtime provider');
}

/**
 * Poll deployment status + logs until a terminal state, printing log lines as
 * they arrive. Resolves with `'ready'`; throws on `failed`/`cancelled`/timeout.
 */
async function pollDeployment(
  apiUrl: string,
  deploymentId: string,
  token: string,
  opts: { pollIntervalMs: number; maxPolls: number; logger: (line: string) => void },
): Promise<string> {
  const { pollIntervalMs, maxPolls, logger } = opts;
  let lastSequence = 0;
  let status = 'building';
  let record: DeploymentRecord = { status };

  for (let i = 0; i < maxPolls; i++) {
    let retryDelayMs = 0;
    // Check deployment status
    const statusRes = await fetch(`${apiUrl}/v1/deployments/${deploymentId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (statusRes.ok) {
      const data = (await statusRes.json()) as { data: DeploymentRecord };
      record = data.data;
      status = record.status;
    } else if (statusRes.status === 429) {
      retryDelayMs = Math.max(retryDelayMs, retryAfterMs(statusRes));
    }

    // Fetch new logs
    const logsRes = await fetch(`${apiUrl}/v1/deployments/${deploymentId}/logs`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (logsRes.ok) {
      const logsData = (await logsRes.json()) as {
        data: Array<{ sequence: number; stream: string; content?: string; message?: string }>;
      };
      const newLogs = logsData.data.filter((l) => l.sequence > lastSequence);

      for (const log of newLogs) {
        const text = presentDeploymentLog(log.content ?? log.message ?? '');
        const prefix = log.stream === 'stderr' ? '\x1b[31m' : '\x1b[90m';
        logger(`${prefix}${text}\x1b[0m`);
        if (!text.endsWith('\n')) logger('\n');
        lastSequence = log.sequence;
      }
    } else if (logsRes.status === 429) {
      retryDelayMs = Math.max(retryDelayMs, retryAfterMs(logsRes));
    }

    // Check if deployment is done
    if (status === 'ready') return status;
    if (status === 'failed') {
      throw new Error(presentDeploymentLog(record.meta?.build_error || 'Deployment failed.'));
    }
    if (status === 'cancelled') {
      throw new Error('Deployment was cancelled.');
    }

    await new Promise((resolve) => setTimeout(resolve, Math.max(pollIntervalMs, retryDelayMs)));
  }

  const timeoutMinutes = Math.max(1, Math.round((maxPolls * pollIntervalMs) / 60_000));
  throw new Error(
    `Deployment is still running after about ${timeoutMinutes} minute(s) ` +
    `(${maxPolls} checks). Inspect it with vura deployments.`,
  );
}

/** `error.message` from a Vura API error body (`{ error: { message } }`), if it has one. */
function apiErrorMessage(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || !('error' in body)) return undefined;
  const { error } = body;
  if (typeof error !== 'object' || error === null || !('message' in error)) return undefined;
  return typeof error.message === 'string' ? error.message : undefined;
}
