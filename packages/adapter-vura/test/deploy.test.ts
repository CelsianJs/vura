import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deployToVura } from '../src/index.js';
import { buildManifest } from '@celsian/vura-core';
import {
  ACTION_ENDPOINT,
  deriveRequiredFeatures,
  parseManifest,
  resolveMiddlewarePlacement,
  resolvePagePlacement,
  type ApiRoute,
  type FunctionArtifact,
  type PageMode,
  type PageRoute,
  type RouteManifest,
} from '../../contract/src/index.js';

const execFileAsync = promisify(execFile);

async function listArchive(buffer: Buffer): Promise<string[]> {
  const root = await mkdtemp(join(tmpdir(), 'vura-deploy-list-'));
  const archive = join(root, 'artifact.tar.gz');
  try {
    await writeFile(archive, buffer);
    const { stdout } = await execFileAsync('tar', ['-tzf', archive]);
    return stdout.split('\n').filter(Boolean).map((entry) => entry.replace(/^\.\//, '').replace(/\/$/, ''));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function listArchiveVerbose(buffer: Buffer): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'vura-deploy-list-'));
  const archive = join(root, 'artifact.tar.gz');
  try {
    await writeFile(archive, buffer);
    const { stdout } = await execFileAsync('tar', ['-tvzf', archive]);
    return stdout;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function runFromArchive(buffer: Buffer, script: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'vura-deploy-run-'));
  const archive = join(root, 'artifact.tar.gz');
  try {
    await writeFile(archive, buffer);
    await execFileAsync('tar', ['-xzf', archive, '-C', root]);
    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], { cwd: root });
    return stdout.trim();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * Build a scripted `fetch` mock.
 *
 * The deploy flow makes exactly these calls in order:
 *   1. POST {api}/v1/projects/{projectId}/deployments   → 201 create
 *   then, per poll iteration:
 *   2. GET  {api}/v1/deployments/{id}                    → status
 *   3. GET  {api}/v1/deployments/{id}/logs               → logs
 *
 * We script the status endpoint to return `building` once (with two log
 * lines available) and then `ready`.
 */
function jsonResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
  } as unknown as Response;
}

describe('deployToVura', () => {
  let distDir: string;

  beforeEach(async () => {
    distDir = await mkdtemp(join(tmpdir(), 'vura-deploy-test-'));
    await writeFile(join(distDir, 'manifest.json'), JSON.stringify({ pages: [], api: [] }));
    await mkdir(join(distDir, 'static'), { recursive: true });
    await writeFile(join(distDir, 'static', 'index.html'), '<!doctype html>hi');
  });

  afterEach(async () => {
    await rm(distDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('uploads the artifact, streams logs, and resolves when ready', async () => {
    const logLines = [
      { sequence: 1, stream: 'stdout', content: 'Installing deps\n' },
      { sequence: 2, stream: 'stdout', content: 'Build complete\n' },
    ];

    let statusPoll = 0;
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith('/v1/projects/proj_123/deployments')) {
        expect(init?.method).toBe('POST');
        expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer tok_abc');
        expect(init?.body).toBeInstanceOf(FormData);
        return jsonResponse(201, { data: { id: 'dep_1', url: 'app.vura.io', status: 'building' } });
      }
      if (u.endsWith('/v1/deployments/dep_1/logs')) {
        return jsonResponse(200, { data: logLines });
      }
      if (u.endsWith('/v1/deployments/dep_1')) {
        statusPoll++;
        return jsonResponse(200, {
          data: { id: 'dep_1', url: 'app.vura.io', status: statusPoll === 1 ? 'building' : 'ready' },
        });
      }
      throw new Error(`unexpected fetch: ${u}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const printed: string[] = [];
    const result = await deployToVura({
      distDir,
      apiUrl: 'https://api.test',
      token: 'tok_abc',
      projectId: 'proj_123',
      production: true,
      pollIntervalMs: 1,
      logger: (line: string) => printed.push(line),
    });

    expect(result).toEqual({ deploymentId: 'dep_1', url: 'https://app.vura.io', status: 'ready' });

    // create + (building poll: status+logs) + (ready poll: status+logs)
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls).toContain('https://api.test/v1/projects/proj_123/deployments');
    expect(urls).toContain('https://api.test/v1/deployments/dep_1');
    expect(urls).toContain('https://api.test/v1/deployments/dep_1/logs');

    // log content surfaced to the logger
    const joined = printed.join('');
    expect(joined).toContain('Installing deps');
    expect(joined).toContain('Build complete');
  });

  it('backs off through rate limits and redacts provider internals from streamed logs', async () => {
    let statusPoll = 0;
    let logPoll = 0;
    const fetchMock = vi.fn(async (url: string | URL) => {
      const value = String(url);
      if (value.endsWith('/v1/projects/proj_123/deployments')) {
        return jsonResponse(201, { data: { id: 'dep_rate', url: 'app.vura.io', status: 'building' } });
      }
      if (value.endsWith('/v1/deployments/dep_rate/logs')) {
        logPoll++;
        if (logPoll === 1) return jsonResponse(429, {}, { 'retry-after': '0.001' });
        return jsonResponse(200, {
          data: [{
            sequence: 1,
            stream: 'stdout',
            content: [
              '[deploy:hot-image] Hot server image pushed: registry.fly.io/vura-hot-app:deployment-1',
              'flyctl deploy --config fly.production.toml to vura-hot-app.fly.dev via api.fly.io',
              'FLY_API_TOKEN, fly_region, and FLYCTL_INSTALL are available to Fly Machines',
            ].join('\n') + '\n',
          }],
        });
      }
      if (value.endsWith('/v1/deployments/dep_rate')) {
        statusPoll++;
        if (statusPoll === 1) return jsonResponse(429, {}, { 'retry-after': '0.001' });
        return jsonResponse(200, { data: { status: 'ready' } });
      }
      throw new Error(`unexpected fetch: ${value}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const printed: string[] = [];
    await expect(deployToVura({
      distDir,
      apiUrl: 'https://api.test',
      token: 'tok_abc',
      projectId: 'proj_123',
      pollIntervalMs: 1,
      maxPolls: 3,
      logger: (line) => printed.push(line),
    })).resolves.toMatchObject({ status: 'ready' });

    const output = printed.join('');
    expect(output).toContain('[deploy:runtime-image] runtime image pushed: managed-runtime-image');
    expect(output).toContain('runtime-cli deploy --config runtime-config');
    expect(output).toContain('managed-runtime-domain');
    expect(output).toContain('runtime-provider');
    expect(output).toContain('RUNTIME_PROVIDER_SETTING');
    expect(output).not.toMatch(/fly|hot server image|registry\./i);
  });

  it.each([
    { label: 'missing', write: async (path: string) => rm(path, { force: true }) },
    { label: 'malformed', write: async (path: string) => writeFile(path, '{"api": [}') },
    { label: 'missing required arrays', write: async (path: string) => writeFile(path, JSON.stringify({ api: {} })) },
  ])('fails closed when the built manifest is $label before any network call', async ({ write }) => {
    const manifestPath = join(distDir, 'manifest.json');
    await write(manifestPath);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(deployToVura({
      distDir,
      apiUrl: 'https://api.test',
      token: 'tok_abc',
      projectId: 'proj_123',
      // A supplied manifest must never make an invalid built artifact deployable.
      manifest: { api: [], pages: [] },
      logger: () => {},
    })).rejects.toThrow(/manifest.*vura build/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects with meta.build_error when the deployment fails', async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.endsWith('/v1/projects/proj_123/deployments')) {
        return jsonResponse(201, { data: { id: 'dep_2', url: 'app.vura.io', status: 'building' } });
      }
      if (u.endsWith('/v1/deployments/dep_2/logs')) {
        return jsonResponse(200, { data: [] });
      }
      if (u.endsWith('/v1/deployments/dep_2')) {
        return jsonResponse(200, {
          data: {
            id: 'dep_2',
            status: 'failed',
            meta: {
              build_error: 'esbuild exited 1 after flyctl targeted broken.fly.dev with FLY_API_TOKEN',
            },
          },
        });
      }
      throw new Error(`unexpected fetch: ${u}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      deployToVura({
        distDir,
        apiUrl: 'https://api.test',
        token: 'tok_abc',
        projectId: 'proj_123',
        pollIntervalMs: 1,
        logger: () => {},
      }),
    ).rejects.toThrow(
      'esbuild exited 1 after runtime-cli targeted managed-runtime-domain with RUNTIME_PROVIDER_SETTING',
    );
  });

  it('redacts provider internals from deployment-create API errors', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(400, {
      error: {
        message: 'flyctl rejected fly.production.toml for broken.fly.dev in registry.fly.io/private/app',
      },
    })));

    const error = await deployToVura({
      distDir,
      apiUrl: 'https://api.test',
      token: 'tok_abc',
      projectId: 'proj_123',
      logger: () => {},
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      'runtime-cli rejected runtime-config for managed-runtime-domain in managed-runtime-image',
    );
    expect((error as Error).message).not.toMatch(/fly|registry\./i);
  });

  it('uploads a portable project-root context for Dedicated routes with pnpm-style dependency links', async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'vura-deploy-hot-'));
    const hotDist = join(projectRoot, 'dist');
    let uploaded: Buffer | undefined;
    let uploadedManifest: unknown;

    try {
      await mkdir(join(hotDist, 'server'), { recursive: true });
      await mkdir(join(projectRoot, 'src', 'api', 'tasks'), { recursive: true });
      const virtualStore = join(projectRoot, 'node_modules', '.pnpm');
      const pkg = join(virtualStore, 'pkg@1.0.0', 'node_modules', 'pkg');
      const dep = join(virtualStore, 'dep@1.0.0', 'node_modules', 'dep');
      const workspaceCli = join(projectRoot, 'packages', 'cli');
      const workspaceFramework = join(projectRoot, 'packages', 'what-framework');
      await mkdir(join(pkg, 'node_modules'), { recursive: true });
      await mkdir(join(dep, 'node_modules'), { recursive: true });
      await mkdir(workspaceCli, { recursive: true });
      await mkdir(workspaceFramework, { recursive: true });
      await mkdir(join(projectRoot, 'node_modules', '@celsian'), { recursive: true });
      await mkdir(join(projectRoot, 'node_modules', '.bin'), { recursive: true });
      await writeFile(join(projectRoot, 'package.json'), JSON.stringify({
        type: 'module',
        dependencies: { pkg: '1.0.0' },
        devDependencies: {
          '@celsian/vura-cli': 'workspace:*',
          'what-framework': 'workspace:*',
        },
      }));
      await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: 'pkg', type: 'module', main: 'index.js' }));
      await writeFile(join(pkg, 'index.js'), "import dep from 'dep'; export default dep + 1");
      await writeFile(join(dep, 'package.json'), JSON.stringify({ name: 'dep', type: 'module', main: 'index.js' }));
      await writeFile(join(dep, 'index.js'), 'export default 2');
      await writeFile(join(workspaceCli, 'index.js'), 'throw new Error("dev-only CLI was packaged")');
      await writeFile(join(workspaceFramework, 'index.js'), 'throw new Error("dev-only framework was packaged")');
      await writeFile(join(projectRoot, 'node_modules', '.bin', 'vura'), 'dev-only executable');
      await symlink('../../../../dep@1.0.0/node_modules/dep', join(pkg, 'node_modules', 'dep'), 'dir');
      await symlink('../../../../pkg@1.0.0/node_modules/pkg', join(dep, 'node_modules', 'pkg'), 'dir');
      await symlink('.pnpm/pkg@1.0.0/node_modules/pkg', join(projectRoot, 'node_modules', 'pkg'), 'dir');
      await symlink('../../packages/cli', join(projectRoot, 'node_modules', '@celsian', 'vura-cli'), 'dir');
      await symlink('../packages/what-framework', join(projectRoot, 'node_modules', 'what-framework'), 'dir');
      await writeFile(join(hotDist, 'server', 'entry.js'), 'console.log("hot")');
      await writeFile(
        join(projectRoot, 'src', 'api', 'dedicated.ts'),
        "export const route = { compute: { class: 'dedicated', size: 'medium' } }; export function GET() {}",
      );
      await writeFile(
        join(projectRoot, 'src', 'api', 'tasks', 'cleanup.ts'),
        "export const route = { kind: 'task', compute: { class: 'dedicated', size: 'large' } }; export function POST() {}",
      );

      const manifest = await buildManifest(projectRoot);
      expect(manifest.api).toEqual(expect.arrayContaining([
        expect.objectContaining({
          urlPattern: '/api/dedicated',
          kind: 'hot',
          config: expect.objectContaining({ compute: expect.objectContaining({ class: 'dedicated' }) }),
        }),
        expect.objectContaining({
          urlPattern: '/api/tasks/cleanup',
          kind: 'task',
          config: expect.objectContaining({
            hot: true,
            compute: expect.objectContaining({ class: 'dedicated' }),
          }),
        }),
      ]));
      await writeFile(join(hotDist, 'manifest.json'), JSON.stringify(manifest));

      const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        if (u.endsWith('/v1/projects/proj_hot/deployments')) {
          const form = init?.body as FormData;
          const artifact = form.get('artifact');
          expect(artifact).toBeInstanceOf(Blob);
          uploaded = Buffer.from(await (artifact as Blob).arrayBuffer());
          uploadedManifest = JSON.parse(String(form.get('manifest')));
          return jsonResponse(201, { data: { id: 'dep_hot', url: 'hot.vura.test', status: 'building' } });
        }
        if (u.endsWith('/v1/deployments/dep_hot/logs')) return jsonResponse(200, { data: [] });
        if (u.endsWith('/v1/deployments/dep_hot')) return jsonResponse(200, { data: { status: 'ready' } });
        throw new Error(`unexpected fetch: ${u}`);
      });
      vi.stubGlobal('fetch', fetchMock);

      await deployToVura({
        distDir: hotDist,
        projectRoot,
        apiUrl: 'https://api.test',
        token: 'tok_abc',
        projectId: 'proj_hot',
        manifest,
        pollIntervalMs: 1,
        logger: () => {},
      });

      expect(uploaded).toBeDefined();
      expect(uploadedManifest).toEqual(manifest);
      const entries = await listArchive(uploaded!);
      expect(entries).toContain('dist/manifest.json');
      expect(entries).toContain('dist/server/entry.js');
      expect(entries).toContain('package.json');
      expect(entries).toContain('node_modules/pkg/index.js');
      expect(entries).toContain('node_modules/pkg/node_modules/dep/index.js');
      expect(entries.some((entry) => entry.startsWith('node_modules/.pnpm'))).toBe(false);
      expect(entries.some((entry) => entry.startsWith('node_modules/.bin'))).toBe(false);
      expect(entries.some((entry) => entry.startsWith('node_modules/@celsian'))).toBe(false);
      expect(entries.some((entry) => entry.startsWith('node_modules/what-framework'))).toBe(false);
      expect(await listArchiveVerbose(uploaded!)).not.toContain(' -> ');
      expect(await runFromArchive(uploaded!, "import('pkg').then((mod) => console.log(mod.default))"))
        .toBe('3');
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  it('uploads project context for a canonical Dedicated task with no Dedicated HTTP route', async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'vura-deploy-dedicated-task-'));
    const taskDist = join(projectRoot, 'dist');
    let uploaded: Buffer | undefined;

    try {
      await mkdir(join(taskDist, 'tasks', 'cleanup'), { recursive: true });
      await mkdir(join(projectRoot, 'node_modules'), { recursive: true });
      await writeFile(join(projectRoot, 'package.json'), JSON.stringify({ type: 'module' }));
      await writeFile(join(taskDist, 'tasks', 'cleanup', 'index.js'), 'export async function POST() {}');
      const manifest = {
        api: [{
          kind: 'task',
          filePath: 'src/api/tasks/cleanup.ts',
          urlPattern: '/api/tasks/cleanup',
          methods: ['POST'],
          config: { compute: { class: 'dedicated', size: 'medium' } },
        }],
        pages: [],
      };
      await writeFile(join(taskDist, 'manifest.json'), JSON.stringify(manifest));

      vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
        const value = String(url);
        if (value.endsWith('/v1/projects/proj_task/deployments')) {
          const artifact = (init?.body as FormData).get('artifact') as Blob;
          uploaded = Buffer.from(await artifact.arrayBuffer());
          return jsonResponse(201, { data: { id: 'dep_task', url: 'task.vura.test', status: 'building' } });
        }
        if (value.endsWith('/v1/deployments/dep_task/logs')) return jsonResponse(200, { data: [] });
        if (value.endsWith('/v1/deployments/dep_task')) return jsonResponse(200, { data: { status: 'ready' } });
        throw new Error(`unexpected fetch: ${value}`);
      }));

      await expect(deployToVura({
        distDir: taskDist,
        projectRoot,
        apiUrl: 'https://api.test',
        token: 'tok_abc',
        projectId: 'proj_task',
        pollIntervalMs: 1,
        logger: () => {},
      })).resolves.toMatchObject({ status: 'ready' });

      const entries = await listArchive(uploaded!);
      expect(entries).toContain('dist/manifest.json');
      expect(entries).toContain('dist/tasks/cleanup/index.js');
      expect(entries).toContain('package.json');
      expect(entries).toContain('node_modules');
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  it('rejects dependency links that resolve outside the project before upload', async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'vura-deploy-external-link-'));
    const externalRoot = await mkdtemp(join(tmpdir(), 'vura-deploy-outside-'));
    const hotDist = join(projectRoot, 'dist');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    try {
      await mkdir(hotDist, { recursive: true });
      await mkdir(join(projectRoot, 'node_modules'), { recursive: true });
      await writeFile(join(projectRoot, 'package.json'), JSON.stringify({ type: 'module' }));
      await writeFile(join(externalRoot, 'secret.txt'), 'must-not-be-uploaded');
      await symlink(externalRoot, join(projectRoot, 'node_modules', 'outside-link'), 'dir');
      await writeFile(join(hotDist, 'manifest.json'), JSON.stringify({ api: [{ kind: 'hot' }], pages: [] }));

      await expect(deployToVura({
        distDir: hotDist,
        projectRoot,
        apiUrl: 'https://api.test',
        token: 'tok_abc',
        projectId: 'proj_hot',
        logger: () => {},
      })).rejects.toThrow(/outside its allowed deploy tree/);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
      await rm(externalRoot, { recursive: true, force: true });
    }
  });

  it('rejects dependency links to project secrets before upload', async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'vura-deploy-secret-link-'));
    const hotDist = join(projectRoot, 'dist');
    const pkg = join(projectRoot, 'node_modules', 'pkg');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    try {
      await mkdir(hotDist, { recursive: true });
      await mkdir(pkg, { recursive: true });
      await writeFile(join(projectRoot, 'package.json'), JSON.stringify({ type: 'module' }));
      await writeFile(join(projectRoot, '.env'), 'PRIVATE_REVIEW_SECRET=must-not-upload');
      await symlink('../../.env', join(pkg, 'leaked-env'));
      await writeFile(join(hotDist, 'manifest.json'), JSON.stringify({ api: [{ kind: 'hot' }], pages: [] }));

      await expect(deployToVura({
        distDir: hotDist,
        projectRoot,
        apiUrl: 'https://api.test',
        token: 'tok_abc',
        projectId: 'proj_hot',
        logger: () => {},
      })).rejects.toThrow(/outside its allowed deploy tree/);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  it('keeps Function-only uploads lean even when projectRoot is available', async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'vura-deploy-function-'));
    const functionDist = join(projectRoot, 'dist');
    let uploaded: Buffer | undefined;
    let uploadedManifest: unknown;

    try {
      await mkdir(join(projectRoot, 'node_modules', 'pkg'), { recursive: true });
      await mkdir(join(functionDist, 'functions', 'api_hello'), { recursive: true });
      await mkdir(join(functionDist, 'functions', 'api_heavy'), { recursive: true });
      await mkdir(join(projectRoot, 'src', 'api'), { recursive: true });
      await writeFile(join(projectRoot, 'package.json'), JSON.stringify({ type: 'module' }));
      await writeFile(join(projectRoot, 'node_modules', 'pkg', 'large.js'), 'not needed');
      await writeFile(join(functionDist, 'functions', 'api_hello', 'index.js'), 'export default {}');
      await writeFile(join(functionDist, 'functions', 'api_heavy', 'index.js'), 'export default {}');
      await writeFile(
        join(projectRoot, 'src', 'api', 'hello.ts'),
        "export const route = { compute: { class: 'function', memory: '1gb' } }; export function GET() {}",
      );
      await writeFile(
        join(projectRoot, 'src', 'api', 'heavy.ts'),
        "export const route = { compute: { class: 'function', memory: '12gb' } }; export function GET() {}",
      );

      const manifest = await buildManifest(projectRoot);
      expect(manifest.api).toEqual(expect.arrayContaining([
        expect.objectContaining({
          urlPattern: '/api/hello',
          kind: 'serverless',
          config: expect.objectContaining({ compute: { class: 'function', memory: '1gb' } }),
        }),
        expect.objectContaining({
          urlPattern: '/api/heavy',
          kind: 'serverless',
          config: expect.objectContaining({ compute: { class: 'function', memory: '12gb' } }),
        }),
      ]));
      await writeFile(join(functionDist, 'manifest.json'), JSON.stringify(manifest));

      const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        if (u.endsWith('/v1/projects/proj_function/deployments')) {
          const form = init?.body as FormData;
          const artifact = form.get('artifact') as Blob;
          uploaded = Buffer.from(await artifact.arrayBuffer());
          uploadedManifest = JSON.parse(String(form.get('manifest')));
          return jsonResponse(201, { data: { id: 'dep_function', url: 'function.vura.test', status: 'building' } });
        }
        if (u.endsWith('/v1/deployments/dep_function/logs')) return jsonResponse(200, { data: [] });
        if (u.endsWith('/v1/deployments/dep_function')) return jsonResponse(200, { data: { status: 'ready' } });
        throw new Error(`unexpected fetch: ${u}`);
      });
      vi.stubGlobal('fetch', fetchMock);

      await deployToVura({
        distDir: functionDist,
        projectRoot,
        apiUrl: 'https://api.test',
        token: 'tok_abc',
        projectId: 'proj_function',
        manifest,
        pollIntervalMs: 1,
        logger: () => {},
      });

      expect(uploaded).toBeDefined();
      expect(uploadedManifest).toEqual(manifest);
      const entries = await listArchive(uploaded!);
      expect(entries).toContain('manifest.json');
      expect(entries).toContain('functions/api_hello/index.js');
      expect(entries).toContain('functions/api_heavy/index.js');
      expect(entries).not.toContain('dist/manifest.json');
      expect(entries).not.toContain('package.json');
      expect(entries.some((entry) => entry.startsWith('node_modules'))).toBe(false);
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  it.each([
    { label: 'Dedicated API route', manifest: { api: [{ kind: 'hot' }], pages: [] } },
    { label: 'canonical Dedicated task', manifest: { api: [{ kind: 'task', config: { compute: { class: 'dedicated' } } }], pages: [] } },
    { label: 'legacy hot task', manifest: { api: [{ kind: 'task', config: { hot: true } }], pages: [] } },
    { label: 'legacy runtime-hot task', manifest: { api: [{ kind: 'task', config: { runtime: 'hot' } }], pages: [] } },
    { label: 'legacy placement-hot task', manifest: { api: [{ kind: 'task', config: { placement: 'hot' } }], pages: [] } },
    { label: 'legacy target-hot task', manifest: { api: [{ kind: 'task', config: { target: 'hot' } }], pages: [] } },
    { label: 'WebSocket API route', manifest: { api: [{ kind: 'serverless', hasWebsocket: true }], pages: [] } },
    { label: 'server page', manifest: { api: [], pages: [{ mode: 'server' }] } },
  ])('fails before upload when a $label lacks project context', async ({ manifest }) => {
    const root = await mkdtemp(join(tmpdir(), 'vura-deploy-context-required-'));
    const built = join(root, 'dist');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    try {
      await mkdir(built, { recursive: true });
      await writeFile(join(built, 'manifest.json'), JSON.stringify(manifest));
      await expect(deployToVura({
        distDir: built,
        apiUrl: 'https://api.test',
        token: 'tok_abc',
        projectId: 'proj_hot',
        // A stale supplied manifest must not override the built artifact.
        manifest: { api: [], pages: [] },
        logger: () => {},
      })).rejects.toThrow(/projectRoot deploy context.*Pass projectRoot, the directory with package\.json and node_modules, to deployToVura/);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

/*
 * The upload carries node_modules only when the platform will run part of
 * the build on the hot server. These manifests have the shape `vura build`
 * writes for one app (an API route, a scheduled task, a hybrid page, two
 * server pages, server actions and middleware), as vura-platform's
 * placement fixture records it, and each is checked by the contract first.
 */
describe('deployToVura node_modules follow the platform placement', () => {
  const MIDDLEWARE = 'src/middleware.ts';
  const helloRoute: ApiRoute = {
    filePath: 'src/api/hello.ts',
    urlPattern: '/api/hello',
    methods: ['GET'],
    kind: 'serverless',
    hasWebsocket: false,
    config: { compute: { class: 'function', memory: '1gb' } },
  };
  const cleanupTask: ApiRoute = {
    filePath: 'src/api/tasks/cleanup.ts',
    urlPattern: '/api/tasks/cleanup',
    methods: ['POST'],
    kind: 'task',
    hasWebsocket: false,
    config: { kind: 'task', schedule: '0 * * * *', compute: { class: 'function', memory: '1gb' } },
  };

  function page(filePath: string, urlPattern: string, mode: PageMode, config: Record<string, unknown> = {}): PageRoute {
    return { filePath, urlPattern, mode, hasLoader: false, hasGetServerData: false, config: { mode, ...config } };
  }

  const home = page('src/pages/index.tsx', '/', 'static');
  const blog = page('src/pages/blog.tsx', '/blog', 'hybrid');
  const dashboard = page('src/pages/dashboard.tsx', '/dashboard', 'server');
  const docs = page('src/pages/docs/[...path].tsx', '/docs/*path', 'server');
  const admin = page('src/pages/admin.tsx', '/admin', 'server', { compute: { class: 'dedicated' } });

  const pagesFunction = (patterns: string[]): FunctionArtifact => ({
    name: 'vura_pages',
    kind: 'pages',
    routes: patterns.map((pattern) => ({ pattern, methods: ['GET', 'HEAD'] })),
  });
  const actionsFunction: FunctionArtifact = {
    name: 'vura_actions',
    kind: 'actions',
    routes: [{ pattern: ACTION_ENDPOINT, methods: ['GET', 'POST'] }],
  };
  const middlewareFunction: FunctionArtifact = {
    name: 'vura_middleware',
    kind: 'middleware',
    routes: [],
    matcher: ['/dashboard', '/api/:path*'],
  };

  function vuraApp(options: {
    pages: PageRoute[];
    functions?: FunctionArtifact[];
    api?: ApiRoute[];
    middleware?: boolean;
    actions?: boolean;
  }): RouteManifest {
    const manifest: RouteManifest = {
      api: options.api ?? [helloRoute, cleanupTask],
      pages: options.pages,
      layouts: [],
      ...(options.middleware === false ? {} : { middleware: MIDDLEWARE }),
      ...(options.actions === false
        ? {}
        : { actions: [{ filePath: 'src/actions/greet.ts', moduleId: 'greet', exports: ['greet'] }] }),
      ...(options.functions ? { functions: options.functions } : {}),
      timestamp: '2026-12-09T00:00:00.000Z',
    };
    // Valid by vura's own rules, so the rows are manifests a build can write.
    parseManifest(manifest, { allowLegacy: true });
    return manifest;
  }

  // Vura 0.12: every server page in the pages Worker, middleware in Workers.
  const workerPagesOnly = vuraApp({
    pages: [home, blog, dashboard, docs],
    functions: [pagesFunction(['/dashboard', '/docs/*path']), actionsFunction, middlewareFunction],
  });
  // Vura 0.12: a page that asks for dedicated compute stays on the hot server.
  const dedicatedPage = vuraApp({
    pages: [admin, home, blog, dashboard, docs],
    functions: [pagesFunction(['/dashboard', '/docs/*path']), actionsFunction, middlewareFunction],
  });
  // Vura 0.12: middleware importing a Node-only module. The build leaves out
  // the pages and middleware Workers, and its API Workers answer 503.
  const nodeOnlyMiddleware = vuraApp({
    pages: [home, blog, dashboard, docs],
    functions: [actionsFunction],
  });
  // Vura 0.12: server actions the build could not emit as a Worker.
  const actionsOnHotServer = vuraApp({
    pages: [home, blog],
    middleware: false,
    functions: [],
  });
  // Vura 0.11: no function table, so server pages run on the hot server.
  const vura011ServerPages = vuraApp({ pages: [home, blog, dashboard, docs] });
  // Vura 0.11 without server pages or Dedicated routes: actions stay unrouted
  // and the deploy never needed node_modules.
  const vura011NoServerPages = vuraApp({ pages: [home, blog] });
  const hybridOnly = vuraApp({ api: [], pages: [home, blog], middleware: false, actions: false });

  type Outcome = { root: string } & ({ entries: string[]; error?: undefined } | { entries?: undefined; error: Error });

  /**
   * Deploy the manifest from a project with package.json and no node_modules,
   * as `vura deploy` does (it always passes the working directory).
   */
  async function deployWithoutNodeModules(manifest: RouteManifest): Promise<Outcome> {
    const root = await mkdtemp(join(tmpdir(), 'vura-deploy-placement-'));
    const built = join(root, 'dist');
    let uploaded: Buffer | undefined;
    try {
      await mkdir(join(built, 'static'), { recursive: true });
      await writeFile(join(built, 'manifest.json'), JSON.stringify(manifest));
      await writeFile(join(built, 'static', 'index.html'), '<!doctype html>hi');
      await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
      vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
        const value = String(url);
        if (value.endsWith('/v1/projects/proj_place/deployments')) {
          const artifact = (init?.body as FormData).get('artifact') as Blob;
          uploaded = Buffer.from(await artifact.arrayBuffer());
          return jsonResponse(201, { data: { id: 'dep_place', url: 'place.vura.test', status: 'building' } });
        }
        if (value.endsWith('/v1/deployments/dep_place/logs')) return jsonResponse(200, { data: [] });
        if (value.endsWith('/v1/deployments/dep_place')) return jsonResponse(200, { data: { status: 'ready' } });
        throw new Error(`unexpected fetch: ${value}`);
      }));

      try {
        await deployToVura({
          distDir: built,
          projectRoot: root,
          apiUrl: 'https://api.test',
          token: 'tok_abc',
          projectId: 'proj_place',
          pollIntervalMs: 1,
          logger: () => {},
        });
      } catch (error) {
        expect(uploaded).toBeUndefined();
        return { root, error: error as Error };
      }
      return { root, entries: await listArchive(uploaded!) };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uploads dist alone when Worker pages serve every server page', async () => {
    const outcome = await deployWithoutNodeModules(workerPagesOnly);
    expect(outcome.error).toBeUndefined();
    expect(outcome.entries).toContain('manifest.json');
    expect(outcome.entries).toContain('static/index.html');
    expect(outcome.entries).not.toContain('package.json');
    expect(outcome.entries!.some((entry) => entry.startsWith('node_modules'))).toBe(false);
  });

  it('uploads dist alone for hybrid pages, which are prerendered', async () => {
    const outcome = await deployWithoutNodeModules(hybridOnly);
    expect(outcome.error).toBeUndefined();
    expect(outcome.entries).not.toContain('package.json');
  });

  it('uploads dist alone for a Vura 0.11 build without server pages or Dedicated routes', async () => {
    const outcome = await deployWithoutNodeModules(vura011NoServerPages);
    expect(outcome.error).toBeUndefined();
    expect(outcome.entries).not.toContain('package.json');
  });

  it('needs node_modules for a page that asks for dedicated compute, and names it', async () => {
    const { error, root } = await deployWithoutNodeModules(dedicatedPage);
    expect(error?.message).toContain(
      'This build runs these on the hot server, so Vura needs node_modules in the project root: /admin (server page). ' +
      'A server page runs there when the build could not write it as a Worker function: it asks for compute other than function',
    );
    expect(error?.message).toContain(
      `${root} has none. Run \`npm install\`, \`pnpm install\`, \`yarn install\` or \`bun install\` there, ` +
      'or build on the platform with `vura-platform deploy --git`.',
    );
    expect(error?.message).not.toContain('/dashboard');
    expect(error?.message).not.toContain('server actions');
  });

  it('needs node_modules when the middleware cannot run in a Worker, and names the routes and pages', async () => {
    const { error } = await deployWithoutNodeModules(nodeOnlyMiddleware);
    expect(error?.message).toContain(
      'This build runs these on the hot server, so Vura needs node_modules in the project root: ' +
      '/api/hello (API route behind middleware that cannot run in a Worker), ' +
      '/dashboard (server page), /docs/*path (server page).',
    );
    expect(error?.message).toContain('or the middleware cannot run in a Worker.');
    // Tasks are reached at /__tasks, which middleware never sees.
    expect(error?.message).not.toContain('/api/tasks/cleanup');
  });

  it('needs node_modules when the build keeps server actions on the hot server', async () => {
    const { error } = await deployWithoutNodeModules(actionsOnHotServer);
    expect(error?.message).toContain(
      'This build runs these on the hot server, so Vura needs node_modules in the project root: ' +
      `${ACTION_ENDPOINT} (server actions). ` +
      'The server actions run there when the build could not write them as a Worker function, ' +
      'because they need a module or code generation a Worker cannot run.',
    );
    expect(error?.message).not.toContain('A server page runs there');
  });

  it('needs node_modules for a Vura 0.11 build with server pages, as before', async () => {
    const { error } = await deployWithoutNodeModules(vura011ServerPages);
    expect(error?.message).toContain(
      'This build runs these on the hot server, so Vura needs node_modules in the project root: ' +
      `/dashboard (server page), /docs/*path (server page), ${ACTION_ENDPOINT} (server actions). ` +
      'This build has no Worker function table, so every server page and server action runs there.',
    );
  });

  // Shapes only a hand-edited or corrupted manifest has. The platform refuses
  // the table, so the deploy must not ask for node_modules instead.
  it.each([
    ['routes that are not a list', [{ name: 'vura_pages', kind: 'pages', routes: 'all' }], 'functions[0].routes must list absolute URL patterns'],
    ['two pages functions', [
      { name: 'vura_pages', kind: 'pages', routes: [{ pattern: '/dashboard', methods: ['GET'] }] },
      { name: 'vura_pages_2', kind: 'pages', routes: [{ pattern: '/docs/*path', methods: ['GET'] }] },
    ], 'functions[1].kind pages appears twice'],
    ['a relative page pattern', [
      { name: 'vura_pages', kind: 'pages', routes: [{ pattern: 'dashboard', methods: ['GET'] }, { pattern: '/docs/*path', methods: ['GET'] }] },
    ], 'functions[0].routes must list absolute URL patterns'],
  ])('refuses a function table with %s before upload, without asking for node_modules', async (_label, functions, detail) => {
    const malformed = { ...workerPagesOnly, functions };
    const { error } = await deployWithoutNodeModules(malformed as unknown as RouteManifest);
    expect(error?.message).toContain(`This build's Worker function table (functions in `);
    expect(error?.message).toContain(`is invalid: ${detail}. Run \`vura build\` again before deploying.`);
    expect(error?.message).not.toContain('node_modules');
  });

  // The platform's compute intent: legacy hot markers count for tasks only,
  // and the requested class is read from compute.class, then computeClass,
  // then runtimeClass, trimmed and lowercased.
  it.each([
    ['a serverless route with hot: true', { hot: true }, false],
    ["a serverless route with runtime: 'hot'", { runtime: 'hot' }, false],
    ["computeClass: ' Dedicated '", { computeClass: ' Dedicated ' }, true],
    ["runtimeClass: 'DEDICATED'", { runtimeClass: 'DEDICATED' }, true],
    ["compute.class: 'function' over computeClass: 'dedicated'", { compute: { class: 'function' }, computeClass: 'dedicated' }, false],
  ] as const)('places %s as the platform does', async (_label, config, onHotServer) => {
    const route: ApiRoute = { ...helloRoute, config: { ...config } };
    const { error } = await deployWithoutNodeModules(vuraApp({ api: [route], pages: [home], middleware: false, actions: false }));
    if (onHotServer) {
      expect(error?.message).toContain('so Vura needs node_modules in the project root: /api/hello (dedicated route).');
    } else {
      expect(error).toBeUndefined();
    }
  });

  it("places a task with placement: ' HOT ' on the hot server", async () => {
    const task: ApiRoute = { ...cleanupTask, config: { kind: 'task', placement: ' HOT ' } };
    const { error } = await deployWithoutNodeModules(vuraApp({ api: [task], pages: [home], middleware: false, actions: false }));
    expect(error?.message).toContain('/api/tasks/cleanup (dedicated route).');
  });

  // For routes as `vura build` writes them, the platform's Dedicated routes
  // are the ones the contract derives dedicated-compute or websocket for.
  it('places compiled API routes and tasks as the contract reads them', async () => {
    const project = await mkdtemp(join(tmpdir(), 'vura-deploy-compiled-routes-'));
    try {
      const sources: Record<string, string> = {
        'plain.ts': 'export function GET() {}',
        'function.ts': "export const route = { compute: { class: 'function', memory: '4gb' } }; export function GET() {}",
        'dedicated.ts': "export const route = { compute: { class: 'dedicated' } }; export function GET() {}",
        'legacy-hot.ts': 'export const route = { hot: true }; export function GET() {}',
        'kind-hot.ts': "export const route = { kind: 'hot' }; export function GET() {}",
        'socket.ts': 'export function websocket() {} export function GET() {}',
        'job.ts': "export const route = { kind: 'task' }; export function POST() {}",
        'job-hot.ts': "export const route = { kind: 'task', runtime: 'hot' }; export function POST() {}",
        'job-dedicated.ts': "export const route = { kind: 'task', compute: { class: 'dedicated' } }; export function POST() {}",
      };
      await mkdir(join(project, 'src', 'api'), { recursive: true });
      await writeFile(join(project, 'package.json'), JSON.stringify({ type: 'module' }));
      for (const [file, source] of Object.entries(sources)) await writeFile(join(project, 'src', 'api', file), source);
      const manifest = await buildManifest(project);
      expect(manifest.api).toHaveLength(Object.keys(sources).length);

      const { error } = await deployWithoutNodeModules(manifest);
      const named = error?.message ?? '';
      let dedicated = 0;
      for (const route of manifest.api) {
        const features = deriveRequiredFeatures({ ...manifest, api: [route], pages: [] });
        const contractDedicated = features.includes('dedicated-compute') || features.includes('websocket');
        if (contractDedicated) dedicated++;
        expect(named.includes(`${route.urlPattern} (dedicated route)`), route.urlPattern).toBe(contractDedicated);
      }
      // Both outcomes are exercised: six dedicated, three on Function compute.
      expect(dedicated).toBe(6);
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  });

  // The adapter ports the platform's placement rules. Hold its pages and
  // middleware rules equal to this repo's contract on every row.
  it.each([
    ['Worker pages only', workerPagesOnly],
    ['a dedicated page', dedicatedPage],
    ['Node-only middleware', nodeOnlyMiddleware],
    ['actions on the hot server', actionsOnHotServer],
    ['Vura 0.11 server pages', vura011ServerPages],
    ['Vura 0.11 without server pages', vura011NoServerPages],
    ['hybrid pages only', hybridOnly],
  ] as const)('places server pages and middleware as the contract does: %s', async (_label, manifest) => {
    const { error } = await deployWithoutNodeModules(manifest);
    const named = error?.message ?? '';
    for (const entry of manifest.pages) {
      const onHotServer = resolvePagePlacement(manifest, entry).placement === 'dedicated';
      expect(named.includes(`${entry.urlPattern} (server page)`), entry.urlPattern).toBe(onHotServer);
    }
    const middlewareOnHotServer = resolveMiddlewarePlacement(manifest) === 'dedicated';
    for (const route of manifest.api) {
      expect(named.includes(`${route.urlPattern} (API route behind middleware`), route.urlPattern)
        .toBe(middlewareOnHotServer && route.kind === 'serverless');
    }
  });
});
