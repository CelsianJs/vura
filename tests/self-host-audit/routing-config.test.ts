import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { RouteManifest } from '@celsian/vura-core';
import { bootDevServer, bootServer, pageModules, scaffoldAndBuild } from './helpers.js';

let app: Awaited<ReturnType<typeof scaffoldAndBuild>>;
let viteApp: typeof app;
let root: string;

beforeAll(async () => {
  app = await scaffoldAndBuild();
  viteApp = await scaffoldAndBuild({ '@celsian/vura-vite-plugin': '*', vite: '^8.2.4' });
  root = mkdtempSync(join(tmpdir(), 'vura-routing-config-'));
  symlinkSync(join(app.dir, 'node_modules'), join(root, 'node_modules'), 'junction');
  writeFileSync(join(root, 'package.json'), '{ "type": "module" }');
  for (const dir of ['site/pages/nested', 'services', 'src/api', 'src/pages']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  writeFileSync(join(root, 'site/pages/_layout.tsx'), 'export default ({ children }) => <main id="layout">{children}</main>;');
  writeFileSync(join(root, 'site/pages/nested/hybrid.tsx'), `
    export const page = { title: 'Configured hybrid' };
    export default () => <p>inherited hybrid</p>;
  `);
  writeFileSync(join(root, 'site/pages/static.tsx'), `
    export const page = { mode: 'static' };
    export default () => <p>explicit static</p>;
  `);
  writeFileSync(join(root, 'site/pages/request.tsx'), `
    import { useLoaderData } from '@celsian/vura-core';
    export function loader({ request }) { return request.headers.get('x-fixture'); }
    export default () => <p>{useLoaderData()}</p>;
  `);
  writeFileSync(join(root, 'services/count.ts'), 'let count = 0; export function GET() { return { count: ++count }; }');
  writeFileSync(join(root, 'services/dedicated.ts'), "export const kind = 'hot'; export function GET() { return { dedicated: true }; }");
  writeFileSync(join(root, 'services/function.ts'), `
    export const route = { compute: { class: 'function' } };
    export function GET() { return { explicit: true }; }
  `);
  writeFileSync(join(root, 'services/cleanup.ts'), "export const route = { kind: 'task' }; export function POST() { return { cleaned: true }; }");
  writeFileSync(join(root, 'src/api/decoy.ts'), 'export function GET() { return { decoy: true }; }');
  writeFileSync(join(root, 'src/pages/decoy.tsx'), 'export default () => <p>default page</p>;');
}, 300_000);

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  if (app) rmSync(app.dir, { recursive: true, force: true });
  if (viteApp) rmSync(viteApp.dir, { recursive: true, force: true });
});

function cli(args: string[], status = 0) {
  const result = spawnSync(process.execPath, [app.cliBin, ...args], { cwd: root, encoding: 'utf8', timeout: 30_000 });
  expect(result.status, result.error?.message ?? result.stdout + result.stderr).toBe(status);
  return result;
}

function writeConfig(defaultKind: string, defaultMode = 'hybrid') {
  writeFileSync(join(root, 'vura.config.js'), `export default ${JSON.stringify({
    pages: { dir: 'site/pages', defaultMode },
    api: { dir: 'services', defaultKind },
  })};`);
}

/** The scanned routes: the build adds only a timestamp, the Vura version and its `functions` table. */
function routes({ timestamp: _timestamp, vuraVersion: _version, functions: _functions, ...manifest }: RouteManifest) { return manifest; }

it('uses configured directories and defaults in the packed CLI and generated server', async () => {
  writeConfig('hot');
  const manifest: RouteManifest = JSON.parse(cli(['manifest', '--json']).stdout);
  expect(manifest.pages.map(page => [page.urlPattern, page.mode]).sort()).toEqual([
    ['/nested/hybrid', 'hybrid'], ['/request', 'server'], ['/static', 'static'],
  ]);
  expect(manifest.layouts.map(layout => layout.filePath)).toEqual(['site/pages/_layout.tsx']);
  expect(manifest.api.map(route => [route.urlPattern, route.kind]).sort()).toEqual([
    ['/api/cleanup', 'task'], ['/api/count', 'hot'], ['/api/dedicated', 'hot'], ['/api/function', 'serverless'],
  ]);
  expect(manifest.api.find(route => route.urlPattern === '/api/count')?.config.compute).toMatchObject({ class: 'dedicated' });
  const inspection = JSON.parse(cli(['routes', 'inspect', '--json']).stdout);
  expect(inspection.routes.map(route => route.pattern)).toContain('/api/count');

  cli(['build']);
  const built: RouteManifest = JSON.parse(readFileSync(join(root, 'dist/manifest.json'), 'utf8'));
  expect(routes(built)).toEqual(routes(manifest));
  expect(built.functions).toEqual([{ name: 'vura_pages', kind: 'pages', routes: [{ pattern: '/request', methods: ['GET', 'HEAD'] }] }]);
  expect(existsSync(join(root, 'dist/static/request/index.html'))).toBe(false);
  expect([...pageModules(root, '/nested/hybrid').values()].join('')).toContain('inherited hybrid');
  expect(pageModules(root, '/static').size).toBe(0);
  expect(existsSync(join(root, 'dist/functions/api_function/index.js'))).toBe(true);
  expect(existsSync(join(root, 'dist/functions/api_count/index.js'))).toBe(false);

  const server = await bootServer({ NODE_ENV: 'production', PORT: '0', HOST: '127.0.0.1' }, root);
  try {
    const page = await fetch(server.url + '/nested/hybrid');
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<main id="layout"><p>inherited hybrid</p></main>');
    expect(await (await fetch(server.url + '/request', { headers: { 'x-fixture': 'live loader' } })).text()).toContain('live loader');
    for (const count of [1, 2]) expect(await (await fetch(server.url + '/api/count')).json()).toEqual({ count });
    expect(await (await fetch(server.url + '/api/function')).json()).toEqual({ explicit: true });
    for (const path of ['/decoy', '/api/decoy']) expect((await fetch(server.url + path)).status).toBe(404);
  } finally {
    await server.kill();
  }
});

it('uses custom directory edits in standalone dev and task defaults in tasks list', async () => {
  writeConfig('hot');
  const server = await bootDevServer({}, { dir: root, cliBin: app.cliBin });
  try {
    expect(await (await fetch(server.url + '/nested/hybrid')).text()).toContain('inherited hybrid');
    expect(await (await fetch(server.url + '/api/count')).json()).toEqual({ count: 1 });
    writeFileSync(join(root, 'services/count.ts'), 'export function GET() { return { rescanned: true }; }');
    await expect.poll(async () => (await fetch(server.url + '/api/count')).json(), {
      timeout: 5000, interval: 50,
    }).toEqual({ rescanned: true });
  } finally {
    await server.kill();
  }

  writeConfig('task');
  writeFileSync(join(root, 'services/inherited.ts'), 'export function POST() { return { inherited: true }; }');
  const { tasks } = JSON.parse(cli(['tasks', 'list', '--json']).stdout);
  expect(tasks).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'cleanup' }), expect.objectContaining({ name: 'inherited' }),
  ]));
  expect(tasks.map(task => task.name)).not.toContain('function');
  expect(JSON.parse(cli(['tasks', 'run', 'inherited']).stdout).result).toEqual({ inherited: true });
});

it('preserves the conventional defaults and reports invalid settings by file and key', () => {
  rmSync(join(root, 'vura.config.js'));
  const manifest: RouteManifest = JSON.parse(cli(['manifest', '--json']).stdout);
  expect(manifest.pages).toMatchObject([{ urlPattern: '/decoy', mode: 'static' }]);
  expect(manifest.api).toMatchObject([{ urlPattern: '/api/decoy', kind: 'serverless' }]);

  for (const [config, key] of [
    [{ pages: { dir: '../outside' } }, 'pages.dir'],
    [{ api: { dir: 42 } }, 'api.dir'],
    [{ pages: { defaultMode: 'ssg' } }, 'pages.defaultMode'],
    [{ api: { defaultKind: 'worker' } }, 'api.defaultKind'],
  ] as const) {
    writeFileSync(join(root, 'vura.config.js'), `export default ${JSON.stringify(config)};`);
    expect(cli(['manifest', '--json'], 1).stderr).toContain(`vura.config.js ${key}`);
  }
});

it('dispatches packed Vite API routes under a colliding api directory and keeps source private', async () => {
  for (const dir of ['api/accounts', 'public/api/accounts']) mkdirSync(join(root, dir), { recursive: true });
  const routing = { api: { dir: 'api' } };
  writeFileSync(join(root, 'vura.config.js'), `export default ${JSON.stringify(routing)};`);
  writeFileSync(join(root, 'api/index.ts'), 'export function GET() { return { index: true }; }');
  writeFileSync(join(root, 'api/status.ts'), `
    export function GET(req, reply) {
      if (new URL(req.url).searchParams.has('missing')) return reply.status(404).json({ intentional: true });
      return { alive: true };
    }
  `);
  writeFileSync(join(root, 'api/accounts/[name].ts'), 'export function GET(req) { return { name: req.params.name }; }');
  writeFileSync(join(root, 'api/socket.ts'), "export const kind = 'hot'; export function websocket() {}");
  const privateFile = join(root, 'api/accounts/_private.ts');
  writeFileSync(privateFile, 'export const internal = 42;');
  symlinkSync(privateFile, join(root, 'public/api/accounts/alias'));
  writeFileSync(join(root, 'src/middleware.ts'), `
    export default function middleware({ request }) {
      if (new URL(request.url).pathname === '/api/status' && request.headers.has('x-deny')) {
        return new Response('denied by middleware', { status: 401 });
      }
    }
  `);

  cli(['build']);
  const manifest: RouteManifest = JSON.parse(readFileSync(join(root, 'dist/manifest.json'), 'utf8'));
  expect(manifest.api).toContainEqual(expect.objectContaining({
    urlPattern: '/api/socket', hasWebsocket: true, methods: [],
  }));
  const production = await bootServer({ NODE_ENV: 'production', PORT: '0', HOST: '127.0.0.1' }, root);
  try {
    const response = await fetch(production.url + '/api/status');
    const body = await response.text();
    expect(response.status, body).toBe(200);
    expect(JSON.parse(body)).toEqual({ alive: true });
  } finally {
    await production.kill();
  }

  const vite = await bootDevServer({}, { dir: root, cliBin: viteApp.cliBin });
  try {
    expect(vite.stdout()).toContain('[vura] Scanned');
    const base = vite.url;
    for (const [path, body] of [
      ['/api/status', { alive: true }], ['/api', { index: true }], ['/api/accounts/sam', { name: 'sam' }],
    ] as const) {
      const response = await fetch(base + path);
      expect(response.status, path).toBe(200);
      expect(await response.json()).toEqual(body);
    }
    const head = await fetch(base + '/api/status', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    const missing = await fetch(base + '/api/status?missing=1');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ intentional: true });
    const wrongMethod = await fetch(base + '/api/status', { method: 'POST' });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toContain('GET');
    const denied = await fetch(base + '/api/status', { headers: { 'x-deny': 'yes' } });
    expect(denied.status).toBe(401);
    expect(await denied.text()).toBe('denied by middleware');

    for (const path of [
      '/api/status/unregistered', '/api/socket', '/api/status.ts', '/api/status.ts?raw', '/api/status.ts?import',
      '/api/accounts/_private.ts?raw', '/api/accounts/%5fprivate.ts?raw',
      '/api/accounts/alias', '/@fs' + privateFile + '?raw',
    ]) {
      const response = await fetch(base + path);
      expect(response.status, path).toBe(403);
      expect(await response.text()).toBe('Server-only source');
    }
  } finally {
    await vite.kill();
  }
}, 120_000);

it.each(['api', 'src/api'])('serves public API assets before handlers with api.dir=%s in packed production and Vite', async (apiDir) => {
  const dir = mkdtempSync(join(tmpdir(), 'vura-public-api-'));
  try {
    symlinkSync(join(viteApp.dir, 'node_modules'), join(dir, 'node_modules'), 'junction');
    for (const child of [apiDir, 'src', 'public/api']) mkdirSync(join(dir, child), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{ "type": "module" }');
    writeFileSync(join(dir, 'vura.config.js'), `export default ${JSON.stringify({ api: { dir: apiDir } })};`);
    writeFileSync(join(dir, 'public/api/guide.txt'), 'API guide');
    writeFileSync(join(dir, 'public/api/guide%20winter.txt'), 'literal percent');
    writeFileSync(join(dir, 'public/api/guide winter.txt'), 'space');
    writeFileSync(join(dir, 'public/api/status'), 'public status');
    writeFileSync(join(dir, apiDir, 'ready.ts'), 'export function GET() { return { ready: true }; }');
    writeFileSync(join(dir, apiDir, 'status.ts'), `
      export function GET() { return { handler: 'get' }; }
      export function POST() { return { handler: 'post' }; }
    `);
    writeFileSync(join(dir, 'src/middleware.ts'), `
      export default ({ request }) => {
        if (request.headers.has('x-deny')) return new Response('closed', { status: 401 });
      };
    `);
    const build = spawnSync(process.execPath, [viteApp.cliBin, 'build'], { cwd: dir, encoding: 'utf8' });
    expect(build.status, build.stdout + build.stderr).toBe(0);
    for (const mode of ['production', 'vite']) {
      const server = mode === 'production'
        ? await bootServer({ NODE_ENV: 'production', PORT: '0', HOST: '127.0.0.1' }, dir)
        : await bootDevServer({}, { dir, cliBin: viteApp.cliBin });
      try {
        for (const [path, expected] of [
          ['/api/guide.txt', 'API guide'], ['/api/status', 'public status'],
          ['/api/guide%2520winter.txt', 'literal percent'], ['/api/guide%20winter.txt', 'space'],
        ]) {
          const response = await fetch(server.url + path);
          expect.soft([response.status, await response.text()], mode + ' ' + path).toEqual([200, expected]);
          const head = await fetch(server.url + path, { method: 'HEAD' });
          expect.soft([head.status, await head.text()], mode + ' HEAD ' + path).toEqual([200, '']);
          const denied = await fetch(server.url + path, { headers: { 'x-deny': 'yes' } });
          expect.soft([denied.status, await denied.text()], mode + ' middleware ' + path).toEqual([401, 'closed']);
        }
        const post = await fetch(server.url + '/api/status', { method: 'POST' });
        expect(post.status).toBe(200);
        expect(await post.json()).toEqual({ handler: 'post' });
        const ready = await fetch(server.url + '/api/ready');
        expect(ready.status).toBe(200);
        expect(await ready.json()).toEqual({ ready: true });
      } finally {
        await server.kill();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

it('keeps ordinary trailing-slash page and API routes aligned in standalone dev, Vite and production', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vura-trailing-slash-'));
  try {
    const files = {
      'package.json': '{ "type": "module" }',
      'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'what-framework' } }),
      'vura.config.js': "export default { api: { dir: 'api' } };",
      'src/pages/about.tsx': 'export default () => <h1>About us</h1>;',
      'src/pages/work/featured.tsx': `
        export const page = { mode: 'server', streaming: true };
        export default () => <h1>Featured work</h1>;
      `,
      'src/pages/work/[slug].tsx': `
        import { useLoaderData } from '@celsian/vura-core';
        export const page = { mode: 'server' };
        export function loader({ params }) { return params.slug; }
        export default () => <h1>Work: {useLoaderData()}</h1>;
      `,
      'api/filter.ts': 'export function GET(req) { return { tags: req.query.tag }; }',
      'api/work/featured.ts': "export function GET() { return { route: 'featured' }; }",
      'api/work/[slug].ts': 'export function GET(req) { return { slug: req.params.slug }; }',
      'api/status.ts': "export function GET() { return { route: 'status' }; }",
      'public/api/status': 'public status',
      'public/guide winter.txt': 'public guide',
    };
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), contents);
    }
    const modules = join(dir, 'node_modules');
    symlinkSync(join(app.dir, 'node_modules'), modules, 'junction');
    const build = spawnSync(process.execPath, [app.cliBin, 'build'], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
    expect(build.status, build.stdout + build.stderr).toBe(0);
    for (const mode of ['production', 'standalone', 'vite'] as const) {
      if (mode === 'vite') {
        unlinkSync(modules);
        symlinkSync(join(viteApp.dir, 'node_modules'), modules, 'junction');
      }
      const server = mode === 'production'
        ? await bootServer({ NODE_ENV: 'production', HOST: '127.0.0.1', PORT: '0' }, dir)
        : await bootDevServer({}, { dir, cliBin: mode === 'vite' ? viteApp.cliBin : app.cliBin });
      try {
        expect(server.stdout().includes('[vura] Scanned'), mode + ' mode').toBe(mode === 'vite');
        const cases = [
          ['/about/', '<h1>About us</h1>'],
          ['/work/featured/', '>Featured work</h1>'],
          ['/work/caf%C3%A9/', '<h1>Work: café</h1>'],
          ['/api/filter/?tag=first&tag=second', { tags: ['first', 'second'] }],
          ['/api/work/featured/', { route: 'featured' }],
          ['/api/work/caf%C3%A9/', { slug: 'café' }],
          ['/api/status/', 'public status'],
          ['/guide%20winter.txt', 'public guide'],
        ] as const;
        for (const [path, expected] of cases) {
          const response = await fetch(server.url + path, { redirect: 'manual' });
          const body = await response.text();
          expect.soft(response.status, mode + ' ' + path).toBe(200);
          if (typeof expected === 'string') expect.soft(body, mode + ' ' + path).toContain(expected);
          else if (response.ok) expect.soft(JSON.parse(body), mode + ' ' + path).toEqual(expected);
        }
      } finally {
        await server.kill();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
