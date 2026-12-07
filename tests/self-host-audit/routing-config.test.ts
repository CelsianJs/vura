import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { RouteManifest } from '@celsian/vura-core';
import { bootDevServer, bootServer, pageModules, scaffoldAndBuild } from './helpers.js';

let app: Awaited<ReturnType<typeof scaffoldAndBuild>>;
let root: string;

beforeAll(async () => {
  app = await scaffoldAndBuild();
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

function routes({ timestamp: _timestamp, ...manifest }: RouteManifest) { return manifest; }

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
  expect(routes(JSON.parse(readFileSync(join(root, 'dist/manifest.json'), 'utf8')))).toEqual(routes(manifest));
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
