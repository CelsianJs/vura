/**
 * One app, four targets. Writes a project from plain-JS sources, scans it with
 * the real scanner, and sends the same requests to the Node server's API app
 * (createApiApp, which `startVuraServer`, `vura dev` and the Vite plugin use),
 * core's generated function entry, and the Lambda and Cloudflare artifacts
 * their adapters' buildEnd writes. Each answer is `{ status, body }`.
 */
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildManifest, type RouteManifest } from '../packages/core/src/manifest.js';
import { generateFunctionEntry } from '../packages/core/src/build.js';
import { createApiApp, type GlobalHooks } from '../packages/core/src/runtime/api-app.js';
import { cloudflareAdapter } from '../packages/adapter-cloudflare/src/index.js';
import { lambdaAdapter } from '../packages/adapter-lambda/src/index.js';

export interface TargetRequest {
  /** Route file under src/api that serves this request. */
  file: string;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface Answer { status: number; body: unknown }

export interface Project {
  root: string;
  manifest: RouteManifest;
  /** Source of each file under src/api, `_hooks.ts` included. */
  sources: Record<string, string>;
}

const dataUrl = (source: string) => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const importSource = (source: string) => import(/* @vite-ignore */ dataUrl(source));

export async function withProject<T>(sources: Record<string, string>, run: (project: Project) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'vura-target-parity-'));
  try {
    for (const [file, source] of Object.entries(sources)) {
      const full = join(root, 'src/api', file);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, source);
    }
    writeFileSync(join(root, 'package.json'), '{"type":"module"}');
    return await run({ root, manifest: await buildManifest(root), sources });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const routeFor = (project: Project, file: string) =>
  project.manifest.api.find(route => route.filePath === `src/api/${file}`)!;

const requestInit = (request: TargetRequest): RequestInit => ({ method: request.method ?? 'GET', headers: request.headers, body: request.body });

async function answer(response: Response): Promise<Answer> {
  return { status: response.status, body: await response.json() };
}

export async function nodeServer(project: Project, requests: TargetRequest[]): Promise<Answer[]> {
  const hooks = project.sources['_hooks.ts'];
  const routes = await Promise.all(project.manifest.api.map(async route => ({
    ...route,
    module: await importSource(project.sources[route.filePath.slice('src/api/'.length)]),
  })));
  const app = createApiApp({ routes, ...(hooks ? { globalHooks: await importSource(hooks) as GlobalHooks } : {}) });
  const answers: Answer[] = [];
  for (const request of requests) answers.push(await answer(await app.handle(new Request(`http://localhost${request.path}`, requestInit(request)))));
  return answers;
}

export async function functionEntry(project: Project, requests: TargetRequest[]): Promise<Answer[]> {
  const hooks = project.sources['_hooks.ts'];
  const answers: Answer[] = [];
  for (const request of requests) {
    const source = generateFunctionEntry(routeFor(project, request.file), project.root, hooks ? 'src/api/_hooks.ts' : null)
      .replace(/from '\.\/route\.js';/, `from '${dataUrl(project.sources[request.file])}';`)
      .replace(/from '\.\/hooks\.js';/, `from '${hooks ? dataUrl(hooks) : ''}';`);
    const fn = (await importSource(source)).default;
    answers.push(await answer(await fn.fetch(new Request(`http://localhost${request.path}`, requestInit(request)))));
  }
  return answers;
}

function runScript<T = Answer[]>(script: string): T {
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }));
}

async function buildCloudflare(project: Project): Promise<string> {
  const outDir = join(project.root, 'dist-cf');
  await cloudflareAdapter({ name: 'parity', compatibilityDate: '2026-05-10' })
    .buildEnd({ projectRoot: project.root, outDir, manifest: project.manifest, serverEntry: join(outDir, 'server/entry.js'), clientDir: join(outDir, 'client') });
  return pathToFileURL(join(outDir, 'cloudflare/entry.js')).href;
}

export async function cloudflareWorker(project: Project, requests: TargetRequest[]): Promise<Answer[]> {
  const entry = await buildCloudflare(project);
  return runScript(`const mod = await import(${JSON.stringify(entry)});
const answers = [];
for (const { path, method, headers, body } of ${JSON.stringify(requests)}) {
  const response = await mod.default.fetch(new Request('https://example.com' + path, { method: method || 'GET', headers, body }), {}, {});
  answers.push({ status: response.status, body: await response.json() });
}
process.stdout.write(JSON.stringify(answers));`);
}

/** API Gateway's path parameters for a SAM `Path`: `{name}` is one segment, `{name+}` the rest, both decoded. */
function apiGatewayParams(samPath: string, path: string): Record<string, string> | null {
  const expected = samPath.split('/').filter(Boolean);
  const actual = path.split('/').filter(Boolean);
  const params: Record<string, string> = {};
  for (let i = 0; i < expected.length; i++) {
    const greedy = /^\{(\w+)\+\}$/.exec(expected[i]);
    if (greedy) { params[greedy[1]] = decodeURIComponent(actual.slice(i).join('/')); return params; }
    const single = /^\{(\w+)\}$/.exec(expected[i]);
    if (single) params[single[1]] = decodeURIComponent(actual[i]);
    else if (expected[i] !== actual[i]) return null;
  }
  return expected.length === actual.length ? params : null;
}

async function buildLambda(project: Project): Promise<string> {
  const outDir = join(project.root, 'dist-lambda');
  await lambdaAdapter()
    .buildEnd({ projectRoot: project.root, outDir, manifest: project.manifest, serverEntry: join(outDir, 'server/entry.js'), clientDir: join(outDir, 'client') });
  return outDir;
}

/** Lambda takes its params from API Gateway, so each event carries what API Gateway derives from the SAM template's Path. */
export async function lambdaFunctions(project: Project, requests: TargetRequest[]): Promise<Answer[]> {
  const outDir = await buildLambda(project);
  const template = readFileSync(join(outDir, 'template.yaml'), 'utf8');
  const functions = [...template.matchAll(/CodeUri: (\S+)[\s\S]*?Path: (\S+)\s+Method: (\S+)/g)]
    .map(([, codeUri, samPath, method]) => ({ codeUri, samPath, method }));
  const invocations = requests.map(request => {
    const method = request.method ?? 'GET';
    const [rawPath, rawQueryString = ''] = request.path.split('?');
    const target = functions.find(fn => fn.method.toUpperCase() === method && apiGatewayParams(fn.samPath, rawPath) !== null)!;
    return {
      entry: pathToFileURL(join(outDir, target.codeUri, 'index.js')).href,
      event: {
        version: '2.0', rawPath, rawQueryString, isBase64Encoded: false,
        headers: { host: 'example.com', ...request.headers }, body: request.body,
        pathParameters: apiGatewayParams(target.samPath, rawPath), requestContext: { http: { method } },
      },
    };
  });
  return runScript(`const answers = [];
for (const { entry, event } of ${JSON.stringify(invocations)}) {
  const { handler } = await import(entry);
  const result = await handler(event, {});
  answers.push({ status: result.statusCode, body: JSON.parse(result.body) });
}
process.stdout.write(JSON.stringify(answers));`);
}

/** Run a tick without Node's process global, as in a Worker without Node compatibility. */
export async function cloudflareScheduled(project: Project, cron: string): Promise<unknown> {
  const entry = await buildCloudflare(project);
  return runScript<unknown>(`const { stdout } = process;
delete globalThis.process;
const { default: worker } = await import(${JSON.stringify(entry)});
stdout.write(JSON.stringify(await worker.scheduled({ cron: ${JSON.stringify(cron)} }, {}, {})));`);
}

/** Invoke the task function configured for EventBridge in a single-task fixture. */
export async function lambdaScheduled(project: Project): Promise<{ invocation: unknown; timeout: number }> {
  const outDir = await buildLambda(project);
  const template = readFileSync(join(outDir, 'template.yaml'), 'utf8');
  const scheduled = /CodeUri: (\S+)\n(?:      Timeout: (\d+)\n)?      Events:\n        Schedule:/.exec(template);
  if (!scheduled) throw new Error('No scheduled function in the SAM template');
  const [, codeUri, timeoutOverride] = scheduled;
  const timeout = Number(timeoutOverride ?? /^    Timeout: (\d+)$/m.exec(template)?.[1]);
  const entry = pathToFileURL(join(outDir, codeUri, 'index.js')).href;
  const invocation = runScript<unknown>(`const { handler } = await import(${JSON.stringify(entry)});
const event = { source: 'aws.events', 'detail-type': 'Scheduled Event', id: 'evt-1', resources: ['arn:aws:events:rule/tick'] };
try {
  const response = await handler(event, {});
  process.stdout.write(JSON.stringify({ status: response.statusCode, body: JSON.parse(response.body) }));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error.message }));
}`);
  return { invocation, timeout };
}
