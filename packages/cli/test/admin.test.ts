import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { request as httpRequest } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ADMIN_ENV_MAX_BODY_BYTES,
  adminApiHeaders,
  assertSafeAdminBindHost,
  isAllowedAdminRequest,
  isLocalAdminHost,
  listIfPresent,
  parseAdminOptions,
  readIfPresent,
  renderDashboardHtml,
  startAdminServer,
} from '../src/commands/admin.js';
import { deployCommand } from '../src/commands/deploy.js';

describe('CLI admin options', () => {
  it('binds to loopback by default', () => {
    expect(parseAdminOptions([], '/project')).toEqual({
      port: 4000,
      host: '127.0.0.1',
      projectRoot: '/project',
    });
  });

  it('accepts an explicit host and port', () => {
    expect(parseAdminOptions(['--host', '0.0.0.0', '--port', '9000'], '/project')).toEqual({
      port: 9000,
      host: '0.0.0.0',
      projectRoot: '/project',
    });
  });

  it('refuses non-loopback binds because the dashboard manages secrets', () => {
    expect(() => assertSafeAdminBindHost('127.0.0.1')).not.toThrow();
    expect(() => assertSafeAdminBindHost('0.0.0.0')).toThrow('Refusing unsafe host');
    expect(() => assertSafeAdminBindHost('192.168.1.10')).toThrow('Refusing unsafe host');
  });

  it('classifies non-local admin hosts as unsafe to bind silently', () => {
    expect(isLocalAdminHost('127.0.0.1')).toBe(true);
    expect(isLocalAdminHost('localhost')).toBe(true);
    expect(isLocalAdminHost('::1')).toBe(true);
    expect(isLocalAdminHost('0.0.0.0')).toBe(false);
    expect(isLocalAdminHost('192.168.1.10')).toBe(false);
  });
});

describe('CLI admin dashboard rendering', () => {
  it('uses tokenized fetch with JSON headers for env saves', () => {
    const html = renderDashboardHtml('test-token');
    expect(html).toContain("'X-Then-Admin-Token': ADMIN_TOKEN");
    expect(html).toContain("headers: { 'Content-Type': 'application/json' }");
    expect(html).toContain('if (!response.ok)');
    expect(html).toContain('function quoteEnvValue(value)');
    expect(html).not.toContain('headers: apiHeaders');
  });

  it('escapes dynamic HTML before injecting admin state into templates', () => {
    const html = renderDashboardHtml('test-token');
    expect(html).toContain('function h(value)');
    expect(html).toContain('${h(p.name)}');
    expect(html).toContain('${h(d.label)}');
    expect(html).toContain('value="${h(v.value)}"');
  });
});

describe('CLI admin API browser boundary', () => {
  it('limits admin env save bodies to a small local payload', () => {
    expect(ADMIN_ENV_MAX_BODY_BYTES).toBe(128 * 1024);
  });

  it('allows same-origin localhost API requests', () => {
    expect(isAllowedAdminRequest({ host: '127.0.0.1:4000' }, '127.0.0.1', 4000)).toBe(true);
    expect(isAllowedAdminRequest({ host: 'localhost:4000', origin: 'http://localhost:4000' }, '127.0.0.1', 4000)).toBe(true);
  });

  it('rejects cross-origin localhost requests from arbitrary websites', () => {
    expect(isAllowedAdminRequest({ host: '127.0.0.1:4000', origin: 'https://evil.example' }, '127.0.0.1', 4000)).toBe(false);
  });

  it('rejects host header confusion against the local admin port', () => {
    expect(isAllowedAdminRequest({ host: 'evil.example:4000' }, '127.0.0.1', 4000)).toBe(false);
    expect(isAllowedAdminRequest({ host: '127.0.0.1:9999' }, '127.0.0.1', 4000)).toBe(false);
  });

  it('rejects unsafe bind hosts even if the Host header matches', () => {
    expect(isAllowedAdminRequest({ host: '0.0.0.0:4000' }, '0.0.0.0', 4000)).toBe(false);
    expect(isAllowedAdminRequest({ host: '192.168.1.10:4000' }, '192.168.1.10', 4000)).toBe(false);
  });

  it('does not emit wildcard CORS headers for secret-bearing admin APIs', () => {
    expect(adminApiHeaders()).toEqual({
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    expect(adminApiHeaders('text/html; charset=utf-8')).toEqual({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    expect(adminApiHeaders()).not.toHaveProperty('Access-Control-Allow-Origin');
  });
});

describe('CLI deploy command', () => {
  it('fails closed (exit 1) when no credentials are present, without leaking marketing copy', async () => {
    const error = console.error;
    const log = console.log;
    const messages: string[] = [];
    console.error = (message?: unknown) => { messages.push(String(message)); };
    console.log = () => {};
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;

    // Ensure no ambient credentials/env so the auth gate trips deterministically.
    const savedToken = process.env.VURA_TOKEN;
    const savedHome = process.env.HOME;
    const savedUserProfile = process.env.USERPROFILE;
    delete process.env.VURA_TOKEN;
    // Point HOME at a dir with no ~/.vura/credentials so the file read misses.
    process.env.HOME = process.env.USERPROFILE = '/nonexistent-vura-home';

    try {
      await deployCommand([]);
      expect(process.exitCode).toBe(1);
      expect(messages.join('\n')).toMatch(/authenticat/i);
      expect(messages.join('\n')).not.toContain('thenjs.dev');
      expect(messages.join('\n')).not.toContain('celsian.dev');
      expect(messages.join('\n')).not.toContain('Cloudflare');
    } finally {
      console.error = error;
      console.log = log;
      process.exitCode = previousExitCode;
      if (savedToken === undefined) delete process.env.VURA_TOKEN; else process.env.VURA_TOKEN = savedToken;
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
      if (savedUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedUserProfile;
    }
  });
});

describe('CLI admin server on an OS-assigned port', () => {
  // `isAllowedAdminRequest` is unit-tested above and was always correct. The
  // bug was in its caller: `vura admin --port 0` built the allowlist from the
  // *requested* port, so it held `localhost:0` while the browser sent the real
  // one, and every API request was refused as cross-origin even with a valid
  // token. Only a real server can catch that, so this boots one.
  let admin: Awaited<ReturnType<typeof startAdminServer>>;

  beforeAll(async () => {
    admin = await startAdminServer({
      port: 0,
      host: '127.0.0.1',
      projectRoot: process.cwd(),
    });
  }, 30_000);

  afterAll(async () => {
    await admin?.close();
  });

  // Raw http, not fetch: `Host` is a forbidden header name, so undici silently
  // replaces whatever you pass with the real authority. A fetch-based version
  // of the spoofed-Host case below returned 200 and proved nothing.
  const api = (headers: Record<string, string>): Promise<{ status: number; body: string }> =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port: admin.port, path: '/__admin/api/manifest', method: 'GET', headers },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c) => { body += c; });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on('error', reject);
      req.end();
    });

  it('binds a real port rather than reporting the requested 0', () => {
    expect(admin.port).toBeGreaterThan(0);
  });

  it('serves the admin API to a same-origin request carrying the token', async () => {
    const res = await api({
      host: `localhost:${admin.port}`,
      'x-then-admin-token': admin.token,
    });
    expect(res.status).toBe(200);
    expect(() => JSON.parse(res.body)).not.toThrow();
  }, 30_000);

  it('still refuses a request with no token', async () => {
    const res = await api({ host: `localhost:${admin.port}` });
    expect(res.status).toBe(403);
  }, 30_000);

  it('still refuses a spoofed Host header', async () => {
    const res = await api({
      host: `evil.example:${admin.port}`,
      'x-then-admin-token': admin.token,
    });
    expect(res.status).toBe(403);
  }, 30_000);
});

describe('vura admin with missing and broken project files', () => {
  let root: string;
  let admin: Awaited<ReturnType<typeof startAdminServer>>;

  const get = (path: string): Promise<{ status: number; body: string }> =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port: admin.port, path, method: 'GET', headers: { host: `localhost:${admin.port}`, 'x-then-admin-token': admin.token } },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c) => { body += c; });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on('error', reject);
      req.end();
    });

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'vura-admin-files-'));
    mkdirSync(join(root, 'src', 'pages'), { recursive: true });
    admin = await startAdminServer({ port: 0, host: '127.0.0.1', projectRoot: root });
  }, 30_000);

  afterAll(async () => {
    await admin?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('reads an absent file or folder as empty, and throws any other error', async () => {
    expect(await readIfPresent(join(root, 'nope.txt'))).toBeNull();
    expect(await readIfPresent(join(root, 'nope', 'deeper.txt'))).toBeNull();
    expect(await listIfPresent(join(root, 'dist', 'functions'))).toEqual([]);
    await expect(readIfPresent(join(root, 'src'))).rejects.toMatchObject({ code: 'EISDIR' });
  });

  it('answers project and env with defaults when nothing is built and no .env exists', async () => {
    const project = await get('/__admin/api/project');
    expect(project.status).toBe(200);
    expect(JSON.parse(project.body)).toMatchObject({ lastBuild: null, hasServerEntry: false, functionCount: 0, staticPageCount: 0 });
    const env = await get('/__admin/api/env');
    expect(env.status).toBe(200);
    expect(JSON.parse(env.body)).toMatchObject({ env: [], envLocal: [] });
  }, 30_000);

  it('answers a malformed package.json with a 500 naming it, and keeps serving', async () => {
    writeFileSync(join(root, 'package.json'), '{ not json');
    try {
      const broken = await get('/__admin/api/project');
      expect(broken.status).toBe(500);
      expect(JSON.parse(broken.body).error).toMatch(/JSON/);
    } finally {
      rmSync(join(root, 'package.json'));
    }
    expect((await get('/__admin/api/project')).status).toBe(200);
  }, 30_000);
});

describe('vura admin routes, one request each', () => {
  let root: string;
  let admin: Awaited<ReturnType<typeof startAdminServer>>;

  const write = (rel: string, text: string) => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  };

  // Each request on its own socket, so the 413 case (which destroys its socket)
  // cannot fail the request after it.
  const send = (
    method: string,
    path: string,
    { token = true, headers = {}, body }: { token?: boolean; headers?: Record<string, string>; body?: string } = {},
  ): Promise<{ status: number; headers: Record<string, unknown>; body: string }> =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: admin.port,
          path,
          method,
          agent: false,
          headers: { host: `localhost:${admin.port}`, ...(token ? { 'x-then-admin-token': admin.token } : {}), ...headers },
        },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (c) => { text += c; });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
        },
      );
      req.on('error', reject);
      if (body !== undefined) req.write(body);
      req.end();
    });

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'vura-admin-routes-'));
    write('package.json', JSON.stringify({ name: 'fixture-app', version: '1.2.3' }));
    write('src/pages/index.tsx', 'export default function Home() { return null; }\n');
    write('src/pages/dash.tsx', "export const page = { mode: 'server' };\nexport default function Dash() { return null; }\n");
    write('src/pages/mixed.tsx', "export const page = { mode: 'hybrid' };\nexport default function Mixed() { return null; }\n");
    write('src/api/hello.ts', 'export function GET() {}\nexport async function POST() {}\n');
    write('src/api/live.ts', "export const route = { kind: 'hot' };\nexport function GET() {}\n");
    write('src/api/nightly.ts', "export const route = { kind: 'task', schedule: '0 0 * * *', retries: 2 };\nexport function POST() {}\n");
    write('.env', '# comment\n\nPLAIN=one\nQUOTED="two words"\nSINGLE=\'three\'\n=novalue\nNOEQ\n  SPACED = four  \n');
    write('.env.local', 'LOCAL=yes\n');
    write('dist/manifest.json', JSON.stringify({ timestamp: '2026-01-01T00:00:00.000Z' }));
    write('dist/server/entry.js', '');
    write('dist/functions/api_hello.js', '');
    write('dist/functions/task_nightly.js', '');
    // src/api/index.ts builds to functions/api, with no underscore.
    write('dist/functions/api/index.js', '');
    // Worker functions and their sources are not route functions.
    write('dist/functions/vura_pages/index.js', '');
    write('dist/functions/_sources/vura_pages.mjs', '');
    write('dist/static/index.html', '');
    write('dist/static/sub/page.html', '');
    write('dist/static/sub/style.css', '');
    mkdirSync(join(root, 'dist', 'cloudflare'), { recursive: true });
    const log = console.log;
    console.log = () => {};
    try {
      admin = await startAdminServer({ port: 0, host: '127.0.0.1', projectRoot: root });
    } finally {
      console.log = log;
    }
  }, 30_000);

  afterAll(async () => {
    await admin?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('answers a preflight with 204 from the same origin and 403 from any other, for any path', async () => {
    const preflightHeaders = {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'Content-Type, X-Vura-Admin-Token, X-Then-Admin-Token',
    };
    const same = await send('OPTIONS', '/__admin/api/env', { token: false });
    expect(same.status).toBe(204);
    expect(same.headers).toMatchObject(preflightHeaders);
    expect(same.body).toBe('');
    const cross = await send('OPTIONS', '/', { token: false, headers: { origin: 'https://evil.example' } });
    expect(cross.status).toBe(403);
    expect(cross.headers).toMatchObject(preflightHeaders);
    expect(cross.body).toBe('');
  }, 30_000);

  it('checks the token before routing, so an unknown API path without one is 403 and with one is 404', async () => {
    const forbidden = await send('GET', '/__admin/api/nope', { token: false });
    expect(forbidden.status).toBe(403);
    expect(JSON.parse(forbidden.body)).toEqual({ error: 'Forbidden' });
    const evilOrigin = await send('GET', '/__admin/api/project', { headers: { origin: 'https://evil.example' } });
    expect(evilOrigin.status).toBe(403);
    const missing = await send('GET', '/__admin/api/nope');
    expect(missing.status).toBe(404);
    expect(missing.headers).toMatchObject({ 'content-type': 'application/json', 'cache-control': 'no-store' });
    expect(JSON.parse(missing.body)).toEqual({ error: 'Not found' });
  }, 30_000);

  it('matches a route on its method and exact path', async () => {
    expect((await send('POST', '/__admin/api/manifest', { body: '{}' })).status).toBe(404);
    expect((await send('DELETE', '/__admin/api/env')).status).toBe(404);
    expect((await send('GET', '/__admin/api/project/')).status).toBe(404);
    expect((await send('GET', '/__admin/api/project?fresh=1')).status).toBe(200);
  }, 30_000);

  it('serves the dashboard, token inlined, on / and /admin paths only', async () => {
    for (const path of ['/', '/admin', '/admin/routes']) {
      const page = await send('GET', path, { token: false });
      expect(page.status).toBe(200);
      expect(page.headers).toMatchObject({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      expect(page.body).toBe(renderDashboardHtml(admin.token));
      expect(page.body).toContain(admin.token);
    }
    for (const path of ['/elsewhere', '/adminfoo']) {
      const other = await send('GET', path, { token: false });
      expect(other.status, path).toBe(404);
      expect(JSON.parse(other.body), path).toEqual({ error: 'Not found' });
    }
  }, 30_000);

  it('reports the project and its build output', async () => {
    const res = await send('GET', '/__admin/api/project');
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      name: 'fixture-app',
      version: '1.2.3',
      root,
      adapter: null,
      adapterOutput: { cloudflare: true, lambda: false },
      lastBuild: '2026-01-01T00:00:00.000Z',
      hasServerEntry: true,
      hasFunctions: true,
      hasStatic: true,
      functionCount: 3,
      staticPageCount: 2,
      taskEntryCount: 1,
      nodeVersion: process.version,
      platform: process.platform,
    });
  }, 30_000);

  it('parses both env files, skipping comments, blanks and lines without a key, and unquoting values', async () => {
    const res = await send('GET', '/__admin/api/env');
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      env: [
        { key: 'PLAIN', value: 'one' },
        { key: 'QUOTED', value: 'two words' },
        { key: 'SINGLE', value: 'three' },
        { key: 'SPACED', value: 'four' },
      ],
      envLocal: [{ key: 'LOCAL', value: 'yes' }],
      rawEnv: '# comment\n\nPLAIN=one\nQUOTED="two words"\nSINGLE=\'three\'\n=novalue\nNOEQ\n  SPACED = four  \n',
      rawEnvLocal: 'LOCAL=yes\n',
    });
  }, 30_000);

  it('groups routes into deployment targets from the manifest last scanned', async () => {
    const targets = async () => {
      const res = await send('GET', '/__admin/api/deployments');
      expect(res.status).toBe(200);
      return JSON.parse(res.body) as Array<Record<string, unknown>>;
    };
    expect(await targets()).toEqual([
      {
        type: 'hot-server',
        label: 'Hot Server',
        description: 'Long-running Node.js server for hot routes & SSR pages',
        entry: 'dist/server/entry.js',
        url: `http://localhost:${process.env.PORT || 3000}`,
        routes: [
          { pattern: '/api/live', methods: ['GET'] },
          { pattern: '/dash', methods: ['GET'] },
          { pattern: '/mixed', methods: ['GET'] },
        ],
        status: 'ready',
      },
      {
        type: 'static',
        label: 'Static Pages',
        description: 'Pre-rendered HTML pages for CDN deployment',
        directory: 'dist/static/',
        pages: ['/'],
        status: 'ready',
      },
      {
        type: 'serverless',
        label: 'Serverless Functions',
        description: 'Individual function bundles for Lambda/Workers',
        directory: 'dist/functions/',
        functions: [{ pattern: '/api/hello', methods: ['GET', 'POST'] }],
        status: 'ready',
      },
      {
        type: 'tasks',
        label: 'Background Tasks',
        description: 'Scheduled & on-demand task workers',
        directory: 'dist/functions/',
        tasks: [{ pattern: '/api/nightly', schedule: '0 0 * * *', retries: 2, timeout: 30000 }],
        status: 'ready',
      },
    ]);

    // A route added on disk shows in deployments only once a manifest request rescans.
    write('src/api/added.ts', "export const route = { kind: 'hot' };\nexport function GET() {}\n");
    try {
      const hotRoutes = async () => ((await targets())[0].routes as Array<{ pattern: string }>).map(r => r.pattern);
      expect(await hotRoutes()).not.toContain('/api/added');
      const manifest = await send('GET', '/__admin/api/manifest');
      expect(manifest.status).toBe(200);
      expect(JSON.parse(manifest.body).api.map((r: { urlPattern: string }) => r.urlPattern)).toContain('/api/added');
      expect(await hotRoutes()).toContain('/api/added');
    } finally {
      rmSync(join(root, 'src', 'api', 'added.ts'));
      await send('GET', '/__admin/api/manifest');
    }
  }, 30_000);

  it('saves an env file and refuses a bad file name, bad content, bad JSON and a missing token', async () => {
    const save = (body: string, token = true) => send('POST', '/__admin/api/env', { token, body });
    const cases: Array<[string, number, unknown]> = [
      ['{nope', 400, { error: 'Invalid JSON body' }],
      [JSON.stringify({ file: '../escape', content: 'A=1' }), 400, { error: 'Invalid file' }],
      [JSON.stringify({ file: '.env', content: 5 }), 400, { error: 'Invalid env content' }],
      ['null', 400, { error: 'Invalid file' }],
    ];
    for (const [body, status, json] of cases) {
      const res = await save(body);
      expect(res.status, body).toBe(status);
      expect(JSON.parse(res.body), body).toEqual(json);
    }
    const unauthorised = await save(JSON.stringify({ file: '.env.local', content: 'HACK=1\n' }), false);
    expect(unauthorised.status).toBe(403);
    expect(readFileSync(join(root, '.env.local'), 'utf8')).toBe('LOCAL=yes\n');

    const ok = await save(JSON.stringify({ file: '.env.local', content: 'LOCAL=changed\n' }));
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ ok: true });
    expect(readFileSync(join(root, '.env.local'), 'utf8')).toBe('LOCAL=changed\n');
    writeFileSync(join(root, '.env.local'), 'LOCAL=yes\n');
  }, 30_000);

  it('answers 500 naming the error when the env file cannot be written', async () => {
    // A directory where `.env` should be: the request is valid, the write is not.
    const envPath = join(root, '.env');
    const saved = readFileSync(envPath, 'utf8');
    rmSync(envPath);
    mkdirSync(envPath);
    try {
      const res = await send('POST', '/__admin/api/env', { body: JSON.stringify({ file: '.env', content: 'A=1\n' }) });
      expect(res.status).toBe(500);
      expect(JSON.parse(res.body).error).toContain('EISDIR');
    } finally {
      rmSync(envPath, { recursive: true });
      writeFileSync(envPath, saved);
    }
  }, 30_000);

  it('refuses an env body over the limit with 413 and writes nothing', async () => {
    const content = 'A='.padEnd(ADMIN_ENV_MAX_BODY_BYTES + 1, 'x');
    const res = await send('POST', '/__admin/api/env', { body: JSON.stringify({ file: '.env', content }) });
    expect(res.status).toBe(413);
    expect(JSON.parse(res.body)).toEqual({ error: 'Env save payload too large' });
    expect(readFileSync(join(root, '.env'), 'utf8')).not.toContain('xxxx');
    expect((await send('GET', '/__admin/api/project')).status).toBe(200);
  }, 30_000);
});
