/**
 * `vura admin`: a local dashboard for the project's routes, deployment
 * targets, build output and env files.
 *
 * Usage:
 *   vura admin                    Start on 127.0.0.1:4000
 *   vura admin --port 9000        Start on 127.0.0.1:9000
 *   vura admin --host 127.0.0.1   Bind explicitly to loopback
 */

import { randomBytes } from 'node:crypto';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { basename, join } from 'node:path';
import { buildManifest, type RouteManifest } from '@celsian/vura-core';
import { loadConfig } from '../config-loader.js';
import { renderDashboardHtml } from './admin-dashboard.js';

export { renderDashboardHtml };

export const ADMIN_ENV_MAX_BODY_BYTES = 128 * 1024;

/** Whether an fs error means the path (or a folder on it) is not there. */
function isAbsent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** A file's text, or null when it does not exist. Other errors are thrown. */
export async function readIfPresent(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf-8');
  } catch (error) {
    if (isAbsent(error)) return null;
    throw error;
  }
}

/** A folder's entries (recursively when asked), or none when it does not exist. */
export async function listIfPresent(dir: string, recursive = false): Promise<string[]> {
  try {
    return (await readdir(dir, { recursive })).map(String);
  } catch (error) {
    if (isAbsent(error)) return [];
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isAbsent(error)) return false;
    throw error;
  }
}

interface AdminOptions {
  port: number;
  host: string;
  projectRoot: string;
}

export function parseAdminOptions(args: string[], projectRoot = process.cwd()): AdminOptions {
  const portArg = args.find((_, i) => args[i - 1] === '--port');
  const hostArg = args.find((_, i) => args[i - 1] === '--host');

  return {
    port: portArg ? parseInt(portArg, 10) : 4000,
    host: hostArg || '127.0.0.1',
    projectRoot,
  };
}

export function isLocalAdminHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

export function assertSafeAdminBindHost(host: string): void {
  if (!isLocalAdminHost(host)) {
    throw new Error(
      `vura admin must bind to localhost/loopback. Refusing unsafe host "${host}" because the dashboard manages local secrets.`,
    );
  }
}

export function adminApiHeaders(contentType = 'application/json'): Record<string, string> {
  return {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  };
}

export function isAllowedAdminRequest(
  headers: { host?: string | string[]; origin?: string | string[] },
  bindHost: string,
  port: number,
): boolean {
  const hostHeader = Array.isArray(headers.host) ? headers.host[0] : headers.host;
  if (!hostHeader) return false;
  const allowedHosts = new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
  ]);
  if (!isLocalAdminHost(bindHost)) return false;
  allowedHosts.add(`${bindHost}:${port}`);
  if (!allowedHosts.has(hostHeader)) return false;

  const origin = Array.isArray(headers.origin) ? headers.origin[0] : headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return allowedHosts.has(parsed.host) && (parsed.protocol === 'http:' || parsed.protocol === 'https:');
  } catch {
    return false;
  }
}

// ─── API routes ───

/** The project every admin route answers about. */
interface AdminProject {
  root: string;
  name: string;
  adapter: string | null;
  /** Scanned at startup and again on each manifest request; deployments reads the latest. */
  manifest: RouteManifest;
}

/** One API request, reaching its route only after the origin and token checks. */
interface AdminRequest {
  project: AdminProject;
  req: IncomingMessage;
  res: ServerResponse;
}

/** `KEY=value` lines of an env file; blank lines, comments and lines without a key are skipped. */
function parseEnvFile(content: string): Array<{ key: string; value: string }> {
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

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, adminApiHeaders());
  res.end(JSON.stringify(body));
}

async function getManifest({ project, res }: AdminRequest): Promise<void> {
  project.manifest = await buildManifest(project.root);
  sendJson(res, 200, project.manifest);
}

async function getProject({ project, res }: AdminRequest): Promise<void> {
  const dist = join(project.root, 'dist');
  const pkg = JSON.parse((await readIfPresent(join(project.root, 'package.json'))) ?? '{}');
  const builtManifest = await readIfPresent(join(dist, 'manifest.json'));
  const lastBuild: string | null = builtManifest === null ? null : JSON.parse(builtManifest).timestamp ?? null;
  const hasServerEntry = (await readIfPresent(join(dist, 'server', 'entry.js'))) !== null;
  const functions = await listIfPresent(join(dist, 'functions'));
  const staticPageCount = (await listIfPresent(join(dist, 'static'), true)).filter(f => f.endsWith('.html')).length;
  const adapterOutput: Record<string, boolean> = {};
  for (const dir of ['cloudflare', 'lambda']) {
    adapterOutput[dir] = await exists(join(dist, dir));
  }

  sendJson(res, 200, {
    name: pkg.name ?? project.name,
    version: pkg.version ?? '0.0.0',
    root: project.root,
    adapter: project.adapter,
    adapterOutput,
    lastBuild,
    hasServerEntry,
    hasFunctions: functions.length > 0,
    hasStatic: staticPageCount > 0,
    functionCount: functions.length,
    staticPageCount,
    taskEntryCount: functions.filter(f => f.startsWith('task_')).length,
    nodeVersion: process.version,
    platform: process.platform,
  });
}

async function getEnv({ project, res }: AdminRequest): Promise<void> {
  const rawEnv = (await readIfPresent(join(project.root, '.env'))) ?? '';
  const rawEnvLocal = (await readIfPresent(join(project.root, '.env.local'))) ?? '';
  sendJson(res, 200, {
    env: parseEnvFile(rawEnv),
    envLocal: parseEnvFile(rawEnvLocal),
    rawEnv,
    rawEnvLocal,
  });
}

async function saveEnv({ project, req, res }: AdminRequest): Promise<void> {
  try {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buffer = chunk as Buffer;
      totalBytes += buffer.byteLength;
      if (totalBytes > ADMIN_ENV_MAX_BODY_BYTES) {
        sendJson(res, 413, { error: 'Env save payload too large' });
        req.destroy();
        return;
      }
      chunks.push(buffer);
    }
    // A JSON `null` body throws on the property reads below, and lands in the catch.
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { file?: unknown; content?: unknown };

    if (body.file !== '.env' && body.file !== '.env.local') {
      sendJson(res, 400, { error: 'Invalid file' });
      return;
    }
    if (typeof body.content !== 'string') {
      sendJson(res, 400, { error: 'Invalid env content' });
      return;
    }

    await writeFile(join(project.root, body.file), body.content, 'utf-8');
    sendJson(res, 200, { ok: true });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof SyntaxError ? 'Invalid JSON body' : 'Failed to save env file' });
  }
}

async function getDeployments({ project, res }: AdminRequest): Promise<void> {
  const { manifest } = project;
  const deployments: Array<Record<string, unknown>> = [];

  if (manifest.api.some(r => r.kind === 'hot') || manifest.pages.some(p => p.mode === 'server')) {
    deployments.push({
      type: 'hot-server',
      label: 'Hot Server',
      description: 'Long-running Node.js server for hot routes & SSR pages',
      entry: 'dist/server/entry.js',
      url: `http://localhost:${process.env.PORT || 3000}`,
      routes: [
        ...manifest.api.filter(r => r.kind === 'hot').map(r => ({ pattern: r.urlPattern, methods: r.methods })),
        ...manifest.pages.filter(p => p.mode === 'server' || p.mode === 'hybrid').map(p => ({ pattern: p.urlPattern, methods: ['GET'] })),
      ],
      status: 'ready',
    });
  }

  if (manifest.pages.some(p => p.mode === 'static')) {
    deployments.push({
      type: 'static',
      label: 'Static Pages',
      description: 'Pre-rendered HTML pages for CDN deployment',
      directory: 'dist/static/',
      pages: manifest.pages.filter(p => p.mode === 'static').map(p => p.urlPattern),
      status: 'ready',
    });
  }

  const serverlessFns = manifest.api.filter(r => r.kind === 'serverless');
  if (serverlessFns.length > 0) {
    deployments.push({
      type: 'serverless',
      label: 'Serverless Functions',
      description: 'Individual function bundles for Lambda/Workers',
      directory: 'dist/functions/',
      functions: serverlessFns.map(r => ({ pattern: r.urlPattern, methods: r.methods })),
      status: 'ready',
    });
  }

  const taskFns = manifest.api.filter(r => r.kind === 'task');
  if (taskFns.length > 0) {
    deployments.push({
      type: 'tasks',
      label: 'Background Tasks',
      description: 'Scheduled & on-demand task workers',
      directory: 'dist/functions/',
      tasks: taskFns.map(r => ({
        pattern: r.urlPattern,
        schedule: r.config.schedule ?? null,
        retries: r.config.retries ?? 0,
        timeout: r.config.timeout ?? 30000,
      })),
      status: 'ready',
    });
  }

  sendJson(res, 200, deployments);
}

/** Keyed by `METHOD /path`; any other method or path under `/__admin/api/` is a 404. */
const ADMIN_API_ROUTES = new Map<string, (request: AdminRequest) => Promise<void>>([
  ['GET /__admin/api/manifest', getManifest],
  ['GET /__admin/api/project', getProject],
  ['GET /__admin/api/env', getEnv],
  ['POST /__admin/api/env', saveEnv],
  ['GET /__admin/api/deployments', getDeployments],
]);

// ─── Server ───

/**
 * Start the admin server and return once it is listening.
 *
 * Split out of `adminCommand` so tests can drive a real server: the command
 * itself never returns, and the bug this exists to pin lived in the wiring
 * rather than in any function a unit test could reach. `vura admin --port 0`
 * built its same-origin allowlist from the *requested* port, so the allowlist
 * held `localhost:0` while the browser sent the real one and every API request
 * was refused as cross-origin with a valid token in hand.
 */
export async function startAdminServer(opts: AdminOptions): Promise<{
  server: Server;
  port: number;
  token: string;
  close: () => Promise<void>;
}> {
  assertSafeAdminBindHost(opts.host);

  const manifest = await buildManifest(opts.projectRoot);
  const config = await loadConfig(opts.projectRoot);
  const project: AdminProject = {
    root: opts.projectRoot,
    name: basename(opts.projectRoot),
    adapter: config.adapter?.name ?? null,
    manifest,
  };
  const adminToken = randomBytes(32).toString('base64url');

  // The port the server actually bound, which the same-origin allowlist must
  // use (see above). Assigned in the listen callback, before any request can arrive.
  let boundPort = opts.port;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    const method = (req.method ?? 'GET').toUpperCase();
    const sameOrigin = isAllowedAdminRequest(req.headers, opts.host, boundPort);

    if (method === 'OPTIONS') {
      res.writeHead(sameOrigin ? 204 : 403, {
        ...adminApiHeaders(),
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Then-Admin-Token',
      });
      res.end();
      return;
    }

    // Every API path needs the same origin and the token, whether or not a route answers it.
    if (url.pathname.startsWith('/__admin/api/') && (!sameOrigin || req.headers['x-then-admin-token'] !== adminToken)) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }

    const route = ADMIN_API_ROUTES.get(`${method} ${url.pathname}`);
    if (route) {
      await route({ project, req, res });
    } else if (url.pathname === '/' || url.pathname.startsWith('/admin')) {
      res.writeHead(200, adminApiHeaders('text/html; charset=utf-8'));
      res.end(renderDashboardHtml(adminToken));
    } else {
      sendJson(res, 404, { error: 'Not found' });
    }
  };

  // A failure while answering (an unreadable file, a malformed package.json or
  // dist/manifest.json) is a 500 naming it, not an unhandled rejection that
  // takes the dashboard down.
  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`  [vura admin] ${req.method} ${req.url}: ${message}`);
      if (res.headersSent) {
        res.end();
        return;
      }
      sendJson(res, 500, { error: message });
    });
  });

  const onListening = () => {
    const displayHost = opts.host === '127.0.0.1' ? 'localhost' : opts.host;
    const addr = server.address();
    boundPort = addr && typeof addr === 'object' ? addr.port : opts.port;
    const displayUrl = displayHost.includes(':')
      ? `http://[${displayHost}]:${boundPort}`
      : `http://${displayHost}:${boundPort}`;
    // Every line is padded to one width. They used to be padded to four
    // different ones (36, 39, 39 and 38 inside a 41-wide box), so the box only
    // ever looked square by accident of the default port's length.
    const W = 41;
    const line = (text = '') => `  │${text.padEnd(W).slice(0, W)}│`;
    const rule = (l: string, r: string) => `  ${l}${'─'.repeat(W)}${r}`;
    const field = (label: string, value: string) => line(`   ${label.padEnd(12)}${value}`);
    console.log([
      '',
      rule('┌', '┐'),
      line(),
      line('   vura admin'),
      line(),
      field('Dashboard:', displayUrl),
      field('Token:', `${adminToken.slice(0, 8)}...`),
      field('Project:', project.name),
      line(),
      line(`   ${project.manifest.api.length} API routes · ${project.manifest.pages.length} pages`),
      line(),
      rule('└', '┘'),
      '',
    ].join('\n'));
  };

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => {
      onListening();
      resolve();
    });
  });

  return {
    server,
    port: boundPort,
    token: adminToken,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export async function adminCommand(args: string[]): Promise<void> {
  await startAdminServer(parseAdminOptions(args));
  await new Promise(() => {});
}
