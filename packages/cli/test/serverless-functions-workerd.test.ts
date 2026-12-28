/**
 * `vura build` emits server-rendered pages, server actions and middleware as
 * Worker functions, and they run in workerd.
 *
 * Before this suite, every server-mode page went into the hot server entry
 * only, the server actions endpoint and the middleware had no function output
 * at all, and an API function skipped the project's middleware. A platform
 * that serves functions from Workers for Platforms could only route those
 * pages to a hot server.
 *
 * Every assertion about behaviour runs the emitted artifact in workerd
 * (Miniflare), loaded the way the platform uploads a function: `index.js` as
 * the main module plus every sibling `.js`, `.mjs`, `.json` and `.wasm` file
 * in its directory, with `nodejs_compat`. Nothing here inspects the generator.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer, type AddressInfo } from 'node:net';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { buildCommand } from '../src/commands/build.js';
import { createDevBundler } from '../src/commands/dev-bundles.js';
import { importBundle, importRouteModule } from '../src/commands/shared.js';
import { WORKER_NODE_BUILTINS } from '../../core/src/node-builtins.js';
import {
  middlewareMayRun, parseManifest, resolveMiddlewarePlacement, resolvePagePlacement, type RouteManifest,
} from '../../contract/src/index.js';

// Miniflare is wrangler's own copy of workerd's local runner. wrangler is a
// root devDependency; resolving through it avoids a second pin of the same
// runtime.
const requireFromWrangler = createRequire(createRequire(import.meta.url).resolve('wrangler/package.json'));
const miniflare = requireFromWrangler('miniflare') as typeof import('miniflare') & {
  // Miniflare 5 takes `{ workers: [{ config }] }` and ships a converter from
  // the flat options Miniflare 4 took, which are the ones written below.
  convertV4MiniflareOptions?: (options: unknown) => unknown;
};
const { Miniflare } = miniflare;

/** The Vura Platform uploads with nodejs_compat and this compatibility date (WFP_COMPATIBILITY_DATE), pinned so the test does not drift with the calendar. */
const WORKER = { compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'] };

const FILES: Record<string, string> = {
  'src/pages/_layout.tsx': `export default function Layout({ children }) {
  return <div class="shell">{children}</div>;
}
`,
  // Server-rendered, per request, with a loader: the serverless case.
  'src/pages/posts/[slug].tsx': `import { useLoaderData } from '@celsian/vura-core';
export const page = { mode: 'server', title: 'Post' };
export async function loader(ctx) {
  if (ctx.params.slug === 'missing') throw ctx.notFound();
  if (ctx.params.slug === 'moved') throw ctx.redirect('/posts/new', 308);
  return { slug: ctx.params.slug, at: Date.now() };
}
export default function Post() {
  const data = useLoaderData();
  return <article><h1>POST:{data.slug}</h1></article>;
}
`,
  // Server-rendered but kept on the hot server by the page's own config.
  'src/pages/admin.tsx': `export const page = { mode: 'server', compute: { class: 'dedicated' } };
export default function Admin() { return <main>ADMIN</main>; }
`,
  // A class schema 1 never defined for pages. It used to build, and still must.
  'src/pages/legacy.tsx': `export const page = { mode: 'server', compute: { class: 'hot' } };
export default function Legacy() { return <main>LEGACY</main>; }
`,
  'src/pages/news.tsx': `import { useLoaderData } from '@celsian/vura-core';
export const page = { mode: 'server', revalidate: 60 };
export async function loader() { return { headline: 'ISR-NEWS' }; }
export default function News() { return <main>{useLoaderData().headline}</main>; }
`,
  'src/pages/stream.tsx': `export const page = { mode: 'server', streaming: true };
export default function Stream() { return <main>STREAMED-PAGE</main>; }
`,
  'src/pages/env.tsx': `import { useLoaderData } from '@celsian/vura-core';
export const page = { mode: 'server' };
export async function loader() { return { secret: process.env.VURA_TEST_SECRET ?? 'unset' }; }
export default function Env() { return <main>SECRET:{useLoaderData().secret}</main>; }
`,
  // Prerendered at build time: belongs on static storage, not in a function.
  'src/pages/about.tsx': `export const page = { mode: 'hybrid', title: 'About' };
export default function About() { return <main><h1>ABOUT-HYBRID</h1></main>; }
`,
  // node:crypto is one of the built-ins workerd provides under nodejs_compat.
  'src/middleware.ts': `import { createHash } from 'node:crypto';
export const config = { matcher: ['/posts/:slug', '/api/:path*', '/about'] };
export default function middleware(ctx) {
  if (ctx.query.boom) throw new Error('middleware failed');
  if (ctx.pathname === '/posts/private') return ctx.redirect('/login');
  ctx.headers.set('x-mw', 'ran:' + ctx.pathname);
  ctx.headers.set('x-mw-hash', createHash('sha256').update(ctx.pathname).digest('hex').slice(0, 8));
}
`,
  'src/actions/greet.ts': `export async function greet(name: string) {
  return 'hello ' + name;
}
`,
  'src/api/hello.ts': `export async function GET() {
  return { ok: true };
}
`,
};

const roots = new Set<string>();

/**
 * Scaffold `files` into a fresh project, run `vura build` there, and return
 * its root, its dist and each warning printed. `packages` are linked in from
 * the CLI's own node_modules, what-framework always among them.
 */
async function buildApp(files: Record<string, string>, packages: string[] = []): Promise<{ root: string; dist: string; warnings: string[]; logs: string[] }> {
  const root = mkdtempSync(join(tmpdir(), 'vura-serverless-functions-'));
  roots.add(root);
  mkdirSync(join(root, 'node_modules'));
  for (const name of ['what-framework', ...packages]) {
    symlinkSync(fileURLToPath(new URL(`../node_modules/${name}`, import.meta.url)), join(root, 'node_modules', name), 'junction');
  }
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return { root, ...await buildIn(root) };
}

/** Run `vura build` in `root`, returning its dist and each warning and line printed. */
async function buildIn(root: string): Promise<{ dist: string; warnings: string[]; logs: string[] }> {
  const cwd = process.cwd();
  const { log, warn } = console;
  const warnings: string[] = [];
  const logs: string[] = [];
  process.chdir(root);
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try {
    await buildCommand([]);
  } finally {
    console.log = log;
    console.warn = warn;
    process.chdir(cwd);
  }
  return { dist: join(root, 'dist'), warnings, logs };
}

let dist = '';
let warnings: string[] = [];

beforeAll(async () => {
  ({ dist, warnings } = await buildApp(FILES));
}, 120_000);

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** Every file under `dir`, as absolute paths. */
function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]);
}

/** The platform's upload rule (vura-platform function-runtime.ts): index.js plus these siblings. */
const UPLOADED_MODULE = /\.(?:js|mjs|json|wasm)$/i;

/** Start one emitted function in workerd, loaded exactly as the platform uploads it. */
function startFunction(name: string, from = dist, bindings: Record<string, string> = {}): InstanceType<typeof Miniflare> {
  const dir = join(from, 'functions', name);
  const files = walk(dir).filter(file => UPLOADED_MODULE.test(file));
  const index = join(dir, 'index.js');
  expect(files).toContain(index);
  const ordered = [index, ...files.filter(file => file !== index)];
  const options = {
    name,
    modulesRoot: dir,
    modules: ordered.map(file => ({
      type: file.endsWith('.wasm') ? 'CompiledWasm' : file.endsWith('.json') ? 'Text' : 'ESModule',
      path: file,
      contents: readFileSync(file),
    })),
    bindings,
    ...WORKER,
  };
  return new Miniflare((miniflare.convertV4MiniflareOptions?.(options) ?? options) as ConstructorParameters<typeof Miniflare>[0]);
}

/** Run `check` against one emitted function, disposing of workerd after. */
async function withFunction(name: string, check: (mf: InstanceType<typeof Miniflare>) => Promise<void>, from = dist, bindings?: Record<string, string>): Promise<void> {
  const mf = startFunction(name, from, bindings);
  try {
    await check(mf);
  } finally {
    await mf.dispose();
  }
}

function readManifest(from = dist): RouteManifest {
  return parseManifest(readFileSync(join(from, 'manifest.json'), 'utf8'), { allowLegacy: true });
}

const placementOf = (manifest: RouteManifest, pattern: string) =>
  resolvePagePlacement(manifest, manifest.pages.find(p => p.urlPattern === pattern)!);

/** A port nothing listens on, for one Node server. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise(resolve => server.close(resolve));
  return port;
}

/** Start the app's Node server (the hot server), request each path in order, and stop it. */
async function nodeFetch(from: string, paths: string[]): Promise<Array<{ status: number; body: string }>> {
  const port = await freePort();
  const child = spawn(process.execPath, [join(from, 'server', 'entry.js')], {
    cwd: join(from, '..'),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'production' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr!.on('data', chunk => { stderr += chunk; });
  const exited = new Promise(resolve => child.once('exit', resolve));
  try {
    for (let tries = 0; ; tries++) {
      if (child.exitCode !== null || tries === 100) throw new Error(`the Node server did not start: ${stderr}`);
      try {
        await fetch(`http://127.0.0.1:${port}/__vura/ready-probe`);
        break;
      } catch {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    const results: Array<{ status: number; body: string }> = [];
    for (const path of paths) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`);
      results.push({ status: res.status, body: await res.text() });
    }
    return results;
  } finally {
    child.kill();
    await exited;
  }
}

/**
 * Middleware whose `config.matcher`, as the runtime reads it once the module
 * ran, covers `pattern` while a literal in the source says only '/dashboard'.
 * Each is a module Node runs as written. The TS namespace is the exception
 * that proves the reading: its top-level literal is what the runtime reads.
 */
const CHANGED_MATCHERS: Array<[string, (pattern: string) => Record<string, string>]> = [
  ['direct eval', pattern => ({
    'src/middleware.ts': `export const config = { matcher: ['/dashboard'] };\neval("config.matcher.push('${pattern}')");\n`,
  })],
  ['a namespace import of itself', pattern => ({
    'src/middleware.ts': `import * as own from './middleware';\nexport const config = { matcher: ['/dashboard'] };\nown.config.matcher.push('${pattern}');\n`,
  })],
  ['a named import of itself', pattern => ({
    'src/middleware.ts': `import { config as own } from './middleware';\nexport const config = { matcher: ['/dashboard'] };\nown.matcher.push('${pattern}');\n`,
  })],
  ['a helper that imports config back', pattern => ({
    'src/middleware.ts': `import { protect } from './lib/protect';\nexport const config = { matcher: ['/dashboard'] };\nprotect('${pattern}');\n`,
    'src/lib/protect.ts': "import { config } from '../middleware';\nexport function protect(pattern: string) { config.matcher.push(pattern); }\n",
  })],
  ['&& after the literal', pattern => ({
    'src/middleware.ts': `export const config = { matcher: ['/dashboard'] } && { matcher: ['/dashboard', '${pattern}'] };\n`,
  })],
  ['a TS namespace that declares its own config first', pattern => ({
    'src/middleware.ts': `namespace Legacy { export const config = { matcher: ['/dashboard'] }; }\nexport const config = { matcher: ['/dashboard', '${pattern}'] };\n`,
  })],
  ['push', pattern => ({
    'src/middleware.ts': `export const config = { matcher: ['/dashboard'] };\nconfig.matcher.push('${pattern}');\n`,
  })],
  ['Object.assign', pattern => ({
    'src/middleware.ts': `export const config = { matcher: ['/dashboard'] };\nObject.assign(config, { matcher: ['/dashboard', '${pattern}'] });\n`,
  })],
  ['a reassigned matcher', pattern => ({
    'src/middleware.ts': `export const config = { matcher: ['/dashboard'] };\nconfig.matcher = ['/dashboard', '${pattern}'];\n`,
  })],
];

const SESSION_GATE = `export default function middleware(ctx) {
  if (!ctx.cookies.has('session')) return ctx.deny(401);
}
`;

describe('vura build: serverless pages, actions and middleware', () => {
  it('lists the emitted functions in the manifest, and places each page', () => {
    const manifest = readManifest();
    const [pages, ...rest] = manifest.functions!;
    expect(pages!.name).toBe('vura_pages');
    expect(pages!.routes.map(route => route.pattern).sort()).toEqual(['/env', '/news', '/posts/:slug', '/stream']);
    expect(rest).toEqual([
      { name: 'vura_actions', kind: 'actions', routes: [{ pattern: '/__vura/action', methods: ['GET', 'POST'] }] },
      { name: 'vura_middleware', kind: 'middleware', routes: [], matcher: ['/posts/:slug', '/api/:path*', '/about'] },
    ]);
    expect(placementOf(manifest, '/posts/:slug')).toEqual({ placement: 'function', functionName: 'vura_pages' });
    expect(placementOf(manifest, '/admin')).toEqual({ placement: 'dedicated' });
    expect(placementOf(manifest, '/legacy')).toEqual({ placement: 'dedicated' });
    expect(placementOf(manifest, '/about')).toEqual({ placement: 'static' });
    expect(resolveMiddlewarePlacement(manifest)).toBe('function');
  });

  it('carries the matcher so an edge asks the middleware only about files it may match', () => {
    const manifest = readManifest();
    expect(middlewareMayRun(manifest, '/about')).toBe(true);
    expect(middlewareMayRun(manifest, '/about/')).toBe(true);
    expect(middlewareMayRun(manifest, '/api/a/b')).toBe(true);
    expect(middlewareMayRun(manifest, '/_then/pages/about.1234.js')).toBe(false);
    expect(middlewareMayRun(manifest, '/posts/a/b')).toBe(false);
    expect(middlewareMayRun(manifest, '/__vura/action')).toBe(false);
  });

  it('keeps the hybrid page prerendered and out of every function', () => {
    expect(readFileSync(join(dist, 'static', 'about', 'index.html'), 'utf8')).toContain('ABOUT-HYBRID');
    for (const file of walk(join(dist, 'functions', 'vura_pages'))) {
      expect(readFileSync(file, 'utf8')).not.toContain('ABOUT-HYBRID');
    }
  });

  it('keeps every server page, the dedicated ones included, in the hot server entry', () => {
    const entry = readFileSync(join(dist, 'server', 'entry.source.mjs'), 'utf8');
    for (const pattern of ['/posts/:slug', '/admin', '/legacy', '/news']) expect(entry).toContain(JSON.stringify(pattern));
  });

  it('uploads no module the function cannot load', () => {
    const dir = join(dist, 'functions', 'vura_pages');
    const uploaded = walk(dir).filter(file => UPLOADED_MODULE.test(file)).map(file => relative(dir, file).split(sep).join('/'));
    // A thin source importing `@celsian/vura-core` would be uploaded too, and
    // has nothing to resolve that specifier against in a Worker.
    for (const file of uploaded) {
      expect(readFileSync(join(dir, file), 'utf8'), file).not.toMatch(/from ['"]@celsian\/vura-core['"]/);
    }
  });

  it('prints one warning for the build, naming the ISR page and the unknown compute class', () => {
    const ours = warnings.filter(warning => warning.includes('Worker functions'));
    expect(ours).toHaveLength(1);
    expect(ours[0]).toContain('revalidate');
    expect(ours[0]).toContain('/news');
    expect(ours[0]).toContain('src/pages/legacy.tsx');
    expect(ours[0]).not.toContain('/posts/:slug');
  });

  it('renders the server page in workerd, with its layout, loader, middleware and security headers', async () => {
    await withFunction('vura_pages', async (mf) => {
      const res = await mf.dispatchFetch('https://app.example/posts/hello');
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(html).toContain('<div class="shell">');
      expect(html).toContain('POST:hello');
      expect(html).toContain('id="__VURA_LOADER__"');
      expect(html).toContain('<title>Post</title>');
      expect(res.headers.get('x-mw')).toBe('ran:/posts/hello');
      expect(res.headers.get('x-mw-hash')).toMatch(/^[0-9a-f]{8}$/);
      // The Node server marks a response middleware matched as private.
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');

      const head = await mf.dispatchFetch('https://app.example/posts/hello', { method: 'HEAD' });
      expect(head.status).toBe(200);
      await head.arrayBuffer();
    });
  });

  it("answers a loader's notFound with 404 and its redirect with the redirect", async () => {
    await withFunction('vura_pages', async (mf) => {
      const missing = await mf.dispatchFetch('https://app.example/posts/missing');
      expect(missing.status).toBe(404);
      await missing.arrayBuffer();
      const moved = await mf.dispatchFetch('https://app.example/posts/moved', { redirect: 'manual' });
      expect(moved.status).toBe(308);
      expect(moved.headers.get('location')).toBe('/posts/new');
      await moved.arrayBuffer();
    });
  });

  it('renders an ISR page, a streaming page, and a loader reading a secret text binding', async () => {
    await withFunction('vura_pages', async (mf) => {
      const news = await mf.dispatchFetch('https://app.example/news');
      expect(news.status).toBe(200);
      expect(await news.text()).toContain('ISR-NEWS');

      const stream = await mf.dispatchFetch('https://app.example/stream');
      expect(stream.status).toBe(200);
      expect(stream.headers.get('content-type')).toContain('text/html');
      expect(await stream.text()).toContain('STREAMED-PAGE');

      const env = await mf.dispatchFetch('https://app.example/env');
      expect(env.status).toBe(200);
      expect(await env.text()).toContain('SECRET:shh');
    }, dist, { VURA_TEST_SECRET: 'shh' });
  });

  it('answers with the middleware response when middleware returns one', async () => {
    await withFunction('vura_pages', async (mf) => {
      const res = await mf.dispatchFetch('https://app.example/posts/private', { redirect: 'manual' });
      expect(res.status).toBe(307);
      expect(res.headers.get('location')).toBe('/login');
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      await res.arrayBuffer();
    });
  });

  it('answers a middleware error as the Node server does, in every function that runs it', async () => {
    const expectNodeError = async (res: Response) => {
      expect(res.status).toBe(500);
      expect(res.headers.get('content-type')).toBe('application/json');
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(await res.json()).toEqual({ error: 'Internal Server Error' });
    };
    await withFunction('vura_pages', async mf => expectNodeError(await mf.dispatchFetch('https://app.example/posts/x?boom=1') as unknown as Response));
    await withFunction('api_hello', async mf => expectNodeError(await mf.dispatchFetch('https://app.example/api/hello?boom=1') as unknown as Response));
    await withFunction('vura_middleware', async (mf) => {
      const res = await mf.dispatchFetch('https://app.example/about?boom=1');
      expect(res.headers.get('x-vura-middleware')).toBe('respond');
      await expectNodeError(res as unknown as Response);
    });
  });

  it('runs server actions in workerd behind the same-origin and CSRF checks', async () => {
    await withFunction('vura_actions', async (mf) => {
      const sameOrigin = { 'sec-fetch-site': 'same-origin' };
      const tokenRes = await mf.dispatchFetch('https://app.example/__vura/action', { headers: sameOrigin });
      expect(tokenRes.status).toBe(200);
      expect(tokenRes.headers.get('cache-control')).toBe('no-store');
      const { token } = await tokenRes.json() as { token: string };
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      const cookie = tokenRes.headers.get('set-cookie')!;
      expect(cookie).toContain(`__Host-vura-csrf=${token}`);

      const call = await mf.dispatchFetch('https://app.example/__vura/action', {
        method: 'POST',
        headers: {
          ...sameOrigin,
          'content-type': 'application/json',
          cookie: `__Host-vura-csrf=${token}`,
          'x-vura-csrf': token,
          'x-vura-action': 'greet#greet',
        },
        body: JSON.stringify({ args: ['workerd'] }),
      });
      expect(call.status).toBe(200);
      expect(await call.json()).toEqual({ result: 'hello workerd' });

      const forged = await mf.dispatchFetch('https://app.example/__vura/action', {
        method: 'POST',
        headers: { 'sec-fetch-site': 'cross-site', 'content-type': 'application/json', 'x-vura-action': 'greet#greet' },
        body: JSON.stringify({ args: ['x'] }),
      });
      expect(forged.status).toBe(403);
      await forged.arrayBuffer();
    });
  });

  it("refuses an action body over Celsian's default 1 MiB limit with its 413, as the Node server does", async () => {
    // Exactly one byte over the limit, streamed with no Content-Length, so the
    // Worker reads the whole body before it answers. A larger body with a
    // Content-Length was refused before the upload finished, and workerd could
    // then reset the connection: undici reported "fetch failed" instead of the
    // 413 (flaky in CI). The declared-length path is covered by the
    // api.bodyLimit test below, whose body goes out in one write.
    const limit = 1024 * 1024;
    const envelope = JSON.stringify({ args: [''] });
    const body = new TextEncoder().encode(JSON.stringify({ args: ['x'.repeat(limit + 1 - envelope.length)] }));
    expect(body.byteLength).toBe(limit + 1);
    await withFunction('vura_actions', async (mf) => {
      const res = await mf.dispatchFetch('https://app.example/__vura/action', {
        method: 'POST',
        headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-vura-action': 'greet#greet' },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            for (let at = 0; at < body.byteLength; at += 64 * 1024) controller.enqueue(body.subarray(at, at + 64 * 1024));
            controller.close();
          },
        }),
        duplex: 'half',
      });
      expect(res.status).toBe(413);
      expect(await res.json()).toMatchObject({ statusCode: 413, code: 'PAYLOAD_TOO_LARGE', error: expect.stringContaining(`1048576 byte limit (received at least ${limit + 1} bytes)`) });
    });
  });

  it('runs the middleware in front of an API function', async () => {
    await withFunction('api_hello', async (mf) => {
      const res = await mf.dispatchFetch('https://app.example/api/hello');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(res.headers.get('x-mw')).toBe('ran:/api/hello');
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    });
  });

  it('answers the edge for a static file with the middleware decision', async () => {
    await withFunction('vura_middleware', async (mf) => {
      const next = await mf.dispatchFetch('https://app.example/about');
      expect(next.status).toBe(204);
      expect(next.headers.get('x-vura-middleware')).toBe('next');
      expect(next.headers.get('x-vura-middleware-private')).toBe('1');
      expect(next.headers.get('x-mw')).toBe('ran:/about');

      const unmatched = await mf.dispatchFetch('https://app.example/robots.txt');
      expect(unmatched.status).toBe(204);
      expect(unmatched.headers.get('x-vura-middleware')).toBe('next');
      expect(unmatched.headers.get('x-vura-middleware-private')).toBeNull();

      const respond = await mf.dispatchFetch('https://app.example/posts/private', { redirect: 'manual' });
      expect(respond.status).toBe(307);
      expect(respond.headers.get('x-vura-middleware')).toBe('respond');
      expect(respond.headers.get('location')).toBe('/login');
      await respond.arrayBuffer();
    });
  });

  it('leaves to workerd every Node built-in the build treats as provided', async () => {
    const script = `${WORKER_NODE_BUILTINS.map((name, i) => `import * as m${i} from 'node:${name}';`).join('\n')}
export default { fetch() { return new Response(String([${WORKER_NODE_BUILTINS.map((_, i) => `m${i}`).join(', ')}].length)); } };
`;
    const options = { modules: true, script, ...WORKER };
    const mf = new Miniflare((miniflare.convertV4MiniflareOptions?.(options) ?? options) as ConstructorParameters<typeof Miniflare>[0]);
    try {
      expect(await (await mf.dispatchFetch('https://app.example/')).text()).toBe(String(WORKER_NODE_BUILTINS.length));
    } finally {
      await mf.dispose();
    }
  });
});

describe('vura build: what cannot run in a Worker', () => {
  it('writes no function for a project without server pages, actions or middleware', async () => {
    const bare = await buildApp({
      'src/pages/index.tsx': "export const page = { mode: 'static' };\nexport default function Home() { return <h1>HOME</h1>; }\n",
    });
    expect(readManifest(bare.dist)).not.toHaveProperty('functions');
    expect(existsSync(join(bare.dist, 'functions', '_sources'))).toBe(false);
    for (const name of ['vura_pages', 'vura_actions', 'vura_middleware']) {
      expect(existsSync(join(bare.dist, 'functions', name))).toBe(false);
    }
    expect(bare.warnings).toEqual([]);
  }, 60_000);

  it('leaves out only the pages a Worker cannot load, and serves the rest', async () => {
    const page = (name: string, loader: string, extra = '') => `${extra}export const page = { mode: 'server' };
export async function loader() { ${loader} }
export default function Page() { return <p>{'${name}:' + String(useLoaderData().value)}</p>; }
`;
    const loaderData = "import { useLoaderData } from '@celsian/vura-core';\n";
    const app = await buildApp({
      'src/pages/ok.tsx': page('OK', "return { value: 'fine' };", loaderData),
      'src/pages/sqlite.tsx': page('SQLITE', 'return { value: typeof DatabaseSync };', loaderData + "import { DatabaseSync } from 'node:sqlite';\n"),
      // Code generation a request runs, which workerd refuses after startup.
      'src/pages/codegen.tsx': page('CODEGEN', "return { value: new Function('return 1')() };", loaderData),
      'src/pages/call.tsx': page('CALL', "return { value: Function('return 1')() };", loaderData),
      'src/pages/indirect.tsx': page('INDIRECT', "return { value: (0, eval)('1') };", loaderData),
      'src/pages/global.tsx': page('GLOBAL', "return { value: new globalThis.Function('return 1')() };", loaderData),
      'src/pages/alias.tsx': page('ALIAS', "const C = Function; return { value: new C('return 1')() };", loaderData),
      'src/pages/wasm.tsx': page('WASM', 'return { value: typeof await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])) };', loaderData),
      // ajv's compileSchema: new Function in a try whose catch logs and rethrows.
      'src/pages/ajv.tsx': page('AJV', "return { value: compile('return 1')() };",
        loaderData + "function compile(source) { try { return new Function('self', source); } catch (e) { console.error(e); throw e; } }\n"),
      // A literal probe in a try is still code generation when the catch rethrows the refusal.
      'src/pages/rethrow.tsx': page('RETHROW', "try { return { value: new Function('return 3')() }; } catch (e) { console.error(e); throw e; }", loaderData),
      // eta's compile: an aliased Function in a try whose catch rethrows.
      'src/pages/eta.tsx': page('ETA', "return { value: compile('return 2')() };",
        loaderData + "function compile(source) { try { const ctor = Function; return new ctor('it', source); } catch (e) { if (e instanceof SyntaxError) throw new Error('parse: ' + e.message); throw e; } }\n"),
      // Look like code generation and are not, or run only at startup.
      'src/pages/method.tsx': page('METHOD', 'return { value: new Interpreter().run(2) };',
        loaderData + 'class Interpreter { eval(node) { return node * 2; } run(node) { return this.eval(node); } }\n'),
      'src/pages/string.tsx': page('STRING', "// eval(code) in a comment\n  return { value: 'eval(code)'.length };", loaderData),
      'src/pages/guarded.tsx': page('GUARDED', "try { new Function(''); return { value: 'allowed' }; } catch { return { value: 'refused' }; }", loaderData),
      'src/lib/compiled.ts': "export const viaFunction = new globalThis.Function('return 40')();\nexport const viaEval = (0, eval)('2');\n",
      'src/pages/startup.tsx': page('STARTUP', 'return { value: viaFunction + viaEval };', loaderData + "import { viaFunction, viaEval } from '../lib/compiled';\n"),
      // zod 4 aliases Function for its JIT, and turns the JIT off on Workers.
      'src/pages/zod.tsx': page('ZOD', "const user = User.parse({ name: 'Ada', age: 36 }); return { value: user.name + '/' + user.age + '/' + User.safeParse({ name: 1 }).success };",
        loaderData + "import { z } from 'zod';\nconst User = z.object({ name: z.string(), age: z.number().int() });\n"),
      // Code generation the scan finds, kept in the Worker by the page's own say.
      'src/pages/trusted.tsx': `${loaderData}export const page = { mode: 'server', compute: { class: 'function' } };
export async function loader() { const later = () => new Function('return 1'); return { value: typeof later }; }
export default function Page() { return <p>{'TRUSTED:' + useLoaderData().value}</p>; }
`,
    }, ['zod']);
    const kept = ['/guarded', '/method', '/ok', '/startup', '/string', '/trusted', '/zod'];
    const hot = ['/sqlite', '/codegen', '/call', '/indirect', '/global', '/alias', '/wasm', '/ajv', '/rethrow', '/eta'];
    const manifest = readManifest(app.dist);
    expect(manifest.functions!.map(fn => fn.name)).toEqual(['vura_pages']);
    expect(manifest.functions![0]!.routes.map(route => route.pattern).sort()).toEqual(kept);
    for (const pattern of hot) expect(placementOf(manifest, pattern)).toEqual({ placement: 'dedicated' });

    expect(app.warnings).toHaveLength(1);
    expect(app.warnings[0]).toContain('node:sqlite');
    for (const pattern of hot) expect(app.warnings[0]).toContain(`src/pages${pattern}.tsx stays on the hot server`);
    expect(app.warnings[0]).toContain('WebAssembly.compile');
    for (const pattern of kept.filter(p => p !== '/trusted')) expect(app.warnings[0]).not.toContain(`src/pages${pattern}.tsx`);
    expect(app.warnings[0]).toContain("src/pages/trusted.tsx uses Function where a request can run it (src/pages/trusted.tsx), which workerd refuses after startup. It stays in vura_pages because it says compute: { class: 'function' }.");
    expect(app.warnings[0]).not.toContain('src/lib/compiled.ts');
    expect(app.warnings[0]).not.toContain('zod');

    // What the build kept renders in workerd, the startup code generation included.
    await withFunction('vura_pages', async (mf) => {
      for (const [path, text] of [['/ok', 'OK:fine'], ['/method', 'METHOD:4'], ['/string', 'STRING:10'], ['/guarded', 'GUARDED:refused'],
        ['/startup', 'STARTUP:42'], ['/zod', 'ZOD:Ada/36/false'], ['/trusted', 'TRUSTED:function']]) {
        const res = await mf.dispatchFetch(`https://app.example${path}`);
        expect(res.status, path).toBe(200);
        expect(await res.text(), path).toContain(text);
      }
    }, app.dist);
    const entry = readFileSync(join(app.dist, 'server', 'entry.source.mjs'), 'utf8');
    for (const pattern of hot) expect(entry).toContain(JSON.stringify(pattern));
  }, 90_000);

  it('runs middleware using node:crypto, and an API route its matcher does not cover answers as before', async () => {
    const app = await buildApp({
      'src/middleware.ts': `import { createHash } from 'node:crypto';
export const config = { matcher: ['/dashboard/:path*'] };
export default function middleware(ctx) {
  ctx.headers.set('x-path-hash', createHash('sha256').update(ctx.pathname).digest('hex'));
}
`,
      'src/api/public.ts': 'export async function GET() { return { public: true }; }\n',
    });
    expect(app.warnings).toEqual([]);
    const manifest = readManifest(app.dist);
    expect(manifest.functions).toEqual([{ name: 'vura_middleware', kind: 'middleware', routes: [], matcher: ['/dashboard/:path*'] }]);
    await withFunction('api_public', async (mf) => {
      const res = await mf.dispatchFetch('https://app.example/api/public');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ public: true });
      expect(res.headers.get('x-path-hash')).toBeNull();
      expect(res.headers.get('cache-control')).not.toBe('private, no-store');
    }, app.dist);
    await withFunction('vura_middleware', async (mf) => {
      const res = await mf.dispatchFetch('https://app.example/dashboard/a');
      expect(res.headers.get('x-path-hash')).toMatch(/^[0-9a-f]{64}$/);
    }, app.dist);
  }, 60_000);

  it('keeps a guard running when its dependency has code generation a request may never reach', async () => {
    // The shape of depd, which http-errors and body-parser pull in: eval
    // inside a function nothing here calls.
    const app = await buildApp({
      'node_modules/legacy-helper/package.json': JSON.stringify({ name: 'legacy-helper', main: 'index.js' }),
      'node_modules/legacy-helper/index.js': "exports.wrap = function wrap(fn) { return eval('(' + fn + ')'); };\nexports.ready = true;\n",
      'src/middleware.ts': `import { ready } from 'legacy-helper';
export const config = { matcher: ['/api/admin/:path*'] };
export default function middleware(ctx) {
  if (!ready || !ctx.cookies.has('session')) return ctx.deny(401);
}
`,
      'src/api/admin/secret.ts': "export async function GET() { return { secret: 'TOP' }; }\n",
    });
    const manifest = readManifest(app.dist);
    expect(resolveMiddlewarePlacement(manifest)).toBe('function');
    expect(app.warnings).toHaveLength(1);
    expect(app.warnings[0]).toContain('src/middleware.ts uses eval');
    expect(app.warnings[0]).toContain('node_modules/legacy-helper/index.js');
    // A warning that leaves nothing out does not stop the stage from being
    // cached, and a cached build prints it again.
    expect(existsSync(join(app.root, '.vura', 'cache', 'build', 'platform-functions.json'))).toBe(true);
    expect((await buildIn(app.root)).warnings).toEqual(app.warnings);
    await withFunction('api_admin_secret', async (mf) => {
      const denied = await mf.dispatchFetch('https://app.example/api/admin/secret');
      expect(denied.status).toBe(401);
      expect(await denied.text()).not.toContain('TOP');
      const allowed = await mf.dispatchFetch('https://app.example/api/admin/secret', { headers: { cookie: 'session=1' } });
      expect(allowed.status).toBe(200);
      expect(await allowed.json()).toEqual({ secret: 'TOP' });
    }, app.dist);
  }, 60_000);

  it('answers 503 on every API route when middleware a Worker cannot load, whatever its matcher says, and says so', async () => {
    const app = await buildApp({
      'src/middleware.ts': `import { DatabaseSync } from 'node:sqlite';
export const config = { matcher: ['/api/admin/:path*', '/dashboard'] };
export default function middleware(ctx) {
  if (!DatabaseSync || !ctx.cookies.has('session')) return ctx.deny(401);
}
`,
      'src/api/admin/secret.ts': "export async function GET() { return { secret: 'TOP' }; }\n",
      'src/api/public.ts': 'export async function GET() { return { public: true }; }\n',
      'src/pages/dashboard.tsx': "export const page = { mode: 'server' };\nexport default function Dashboard() { return <p>DASH</p>; }\n",
    });
    expect(app.warnings).toHaveLength(1);
    expect(app.warnings[0]).toContain('src/middleware.ts cannot run in a Worker');
    expect(app.warnings[0]).toContain('node:sqlite');
    expect(app.warnings[0]).toContain(' API routes answer 503 on Workers rather than run without it, until a platform serves them from the hot server: ');
    for (const route of ['/api/admin/secret', '/api/public']) expect(app.warnings[0]).toContain(route);
    const manifest = readManifest(app.dist);
    expect(manifest.functions).toEqual([]);
    expect(resolveMiddlewarePlacement(manifest)).toBe('dedicated');
    expect(placementOf(manifest, '/dashboard')).toEqual({ placement: 'dedicated' });
    for (const name of ['vura_pages', 'vura_middleware']) expect(existsSync(join(app.dist, 'functions', name))).toBe(false);

    // The matcher is not consulted: a module that ran can cover more than its literal.
    for (const [fn, path] of [['api_admin_secret', '/api/admin/secret'], ['api_public', '/api/public']]) {
      await withFunction(fn, async (mf) => {
        const res = await mf.dispatchFetch(`https://app.example${path}`, { headers: { cookie: 'session=1' } });
        expect(res.status, path).toBe(503);
        expect(res.headers.get('content-type')).toBe('application/json');
        expect(res.headers.get('cache-control')).toBe('private, no-store');
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(await res.json()).toEqual({ error: 'Service Unavailable' });
      }, app.dist);
    }
  }, 60_000);

  for (const [how, shape] of CHANGED_MATCHERS) {
    it(`answers 503 on a guarded API route when middleware a Worker cannot load changes its matcher by ${how}`, async () => {
      const files = shape('/api/admin/:path*');
      const app = await buildApp({
        ...files,
        'src/middleware.ts': `import { DatabaseSync } from 'node:sqlite';\n${files['src/middleware.ts']}export default function middleware(ctx) {
  if (!DatabaseSync || !ctx.cookies.has('session')) return ctx.deny(401);
}
`,
        'src/api/admin/secret.ts': "export async function GET() { return { secret: 'TOP' }; }\n",
      });
      expect(resolveMiddlewarePlacement(readManifest(app.dist))).toBe('dedicated');
      await withFunction('api_admin_secret', async (mf) => {
        const res = await mf.dispatchFetch('https://app.example/api/admin/secret');
        expect(res.status).toBe(503);
        expect(await res.text()).not.toContain('TOP');
      }, app.dist);
    }, 60_000);

    it(`gives the edge no matcher to skip files by when middleware changes its matcher by ${how}`, async () => {
      const files = shape('/reports/:path*');
      const app = await buildApp({
        ...files,
        'src/middleware.ts': files['src/middleware.ts'] + SESSION_GATE,
        'public/reports/q3.txt': 'Q3 SECRET',
      });
      const manifest = readManifest(app.dist);
      const literal = how.startsWith('a TS namespace') ? { matcher: ['/dashboard', '/reports/:path*'] } : {};
      expect(manifest.functions).toEqual([{ name: 'vura_middleware', kind: 'middleware', routes: [], ...literal }]);
      expect(middlewareMayRun(manifest, '/reports/q3.txt')).toBe(true);
      // What the edge asks: the Worker runs the module and guards the file.
      await withFunction('vura_middleware', async (mf) => {
        const res = await mf.dispatchFetch('https://app.example/reports/q3.txt');
        expect(res.status).toBe(401);
        expect(res.headers.get('x-vura-middleware')).toBe('respond');
      }, app.dist);
      // The hot server guards it too: the change is real, not an artifact of the Worker.
      const [node] = await nodeFetch(app.dist, ['/reports/q3.txt']);
      expect(node!.status).toBe(401);
      expect(node!.body).not.toContain('Q3 SECRET');
    }, 60_000);
  }

  it('keeps the literal matcher when only a page changes its own copy of config, as Node does', async () => {
    const app = await buildApp({
      'src/middleware.ts': `export const config = { matcher: ['/dashboard'] };\n${SESSION_GATE}`,
      'src/pages/admin.tsx': `import { config } from '../middleware';
config.matcher.push('/reports/:path*');
export const page = { mode: 'server' };
export default function Admin() { return <p>ADMIN:{config.matcher.join(',')}</p>; }
`,
      'public/reports/q3.txt': 'Q3 SECRET',
    });
    const manifest = readManifest(app.dist);
    expect(manifest.functions!.find(fn => fn.kind === 'middleware')).toEqual({ name: 'vura_middleware', kind: 'middleware', routes: [], matcher: ['/dashboard'] });
    expect(middlewareMayRun(manifest, '/reports/q3.txt')).toBe(false);
    // The page ran its push first, and the middleware still reads its own literal.
    const [admin, file] = await nodeFetch(app.dist, ['/admin', '/reports/q3.txt']);
    expect(admin!.status).toBe(200);
    expect(admin!.body).toContain('/reports/:path*');
    expect(file).toEqual({ status: 200, body: 'Q3 SECRET' });
  }, 60_000);

  it('answers 503 on every API route when middleware a Worker cannot load has no literal matcher', async () => {
    const app = await buildApp({
      'src/middleware.ts': "import { DatabaseSync } from 'node:sqlite';\nexport default function middleware(ctx) { if (!DatabaseSync) return ctx.deny(); }\n",
      'src/api/public.ts': 'export async function GET() { return { public: true }; }\n',
    });
    expect(app.warnings).toHaveLength(1);
    expect(app.warnings[0]).toContain('from the hot server: /api/public.');
    expect(resolveMiddlewarePlacement(readManifest(app.dist))).toBe('dedicated');
    await withFunction('api_public', async (mf) => {
      const res = await mf.dispatchFetch('https://app.example/api/public');
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'Service Unavailable' });
    }, app.dist);
  }, 60_000);

  it('honors api.bodyLimit in the actions function', async () => {
    const app = await buildApp({
      'vura.config.js': 'export default { api: { bodyLimit: 64 } };\n',
      'src/actions/echo.ts': 'export async function echo(text) { return text; }\n',
    });
    await withFunction('vura_actions', async (mf) => {
      const send = (text: string) => mf.dispatchFetch('https://app.example/__vura/action', {
        method: 'POST',
        headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-vura-action': 'echo#echo' },
        body: JSON.stringify({ args: [text] }),
      });
      const over = await send('x'.repeat(100));
      expect(over.status).toBe(413);
      expect(await over.json()).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', error: expect.stringContaining('64 byte limit') });
      // Under the limit, the request reaches the CSRF check rather than the 413.
      const under = await send('x');
      expect(under.status).not.toBe(413);
      await under.arrayBuffer();
    }, app.dist);
  }, 60_000);

  it('writes no Worker functions with build.workerFunctions: false', async () => {
    const app = await buildApp({
      'vura.config.js': 'export default { build: { workerFunctions: false } };\n',
      'src/middleware.ts': "import { DatabaseSync } from 'node:sqlite';\nexport default function middleware() { void DatabaseSync; }\n",
      'src/pages/live.tsx': "export const page = { mode: 'server' };\nexport default function Live() { return <p>LIVE</p>; }\n",
      'src/actions/echo.ts': 'export async function echo(text) { return text; }\n',
      'src/api/public.ts': 'export async function GET() { return { public: true }; }\n',
    });
    expect(app.warnings).toEqual([]);
    expect(readManifest(app.dist)).not.toHaveProperty('functions');
    expect(readdirSync(join(app.dist, 'functions')).filter(name => name.startsWith('vura_') || name === '_sources')).toEqual([]);
    expect(existsSync(join(app.dist, 'functions', 'api_public', 'middleware.js'))).toBe(false);
    await withFunction('api_public', async (mf) => {
      expect((await mf.dispatchFetch('https://app.example/api/public')).status).toBe(200);
    }, app.dist);
  }, 60_000);
});

describe('vura build: Node built-ins and Workers builds a dependency needs', () => {
  // pg 8.x in miniature. Its CommonJS requires bare built-ins (`dns`,
  // `events`) and a `node:` one, extends a built-in class as it loads, and
  // takes its socket from a package shaped like pg-cloudflare, which has a
  // real build only under the `workerd` condition and imports
  // `cloudflare:sockets` when it connects.
  const PG_LIKE: Record<string, string> = {
    'node_modules/pg-like/package.json': JSON.stringify({ name: 'pg-like', main: 'index.js' }),
    'node_modules/pg-like/index.js': [
      "const dns = require('dns');",
      "const EventEmitter = require('events');",
      "const { promisify } = require('node:util');",
      "const { CloudflareSocket } = require('socket-like');",
      'class Client extends EventEmitter {}',
      'module.exports = {',
      '  lookup: typeof dns.lookup, promisify: typeof promisify, emitter: new Client() instanceof EventEmitter, socket: typeof CloudflareSocket,',
      "  sockets: () => (CloudflareSocket ? new CloudflareSocket().sockets() : Promise.resolve('none')),",
      '};',
      '',
    ].join('\n'),
    'node_modules/socket-like/package.json': JSON.stringify({
      name: 'socket-like',
      exports: { '.': { workerd: { import: './esm/index.mjs', require: './dist/index.js' }, default: './dist/empty.js' } },
    }),
    'node_modules/socket-like/dist/index.js': [
      "const { EventEmitter } = require('events');",
      "class CloudflareSocket extends EventEmitter { async sockets() { const mod = await import('cloudflare:sockets'); return typeof mod.connect; } }",
      'exports.CloudflareSocket = CloudflareSocket;',
      '',
    ].join('\n'),
    'node_modules/socket-like/dist/empty.js': 'exports.default = {};\n',
    'node_modules/socket-like/esm/index.mjs': "import cf from '../dist/index.js';\nexport const CloudflareSocket = cf.CloudflareSocket;\n",
    // An ES module importing a bare built-in, and `process` both ways.
    'node_modules/esm-like/package.json': JSON.stringify({ name: 'esm-like', type: 'module', main: 'index.js' }),
    'node_modules/esm-like/index.js': [
      "import { lookup } from 'dns';",
      "import process from 'node:process';",
      "import bareProcess from 'process';",
      'export const esmLookup = typeof lookup;',
      "export const sameProcess = process === bareProcess && typeof process.env === 'object';",
      '',
    ].join('\n'),
  };
  const USE = `import pg from 'pg-like';
import { esmLookup, sameProcess } from 'esm-like';
export async function readAll() { const { sockets, ...rest } = pg; return { ...rest, esmLookup, sameProcess, sockets: await sockets() }; }
`;
  const IN_WORKERD = { lookup: 'function', promisify: 'function', emitter: true, socket: 'function', esmLookup: 'function', sameProcess: true, sockets: 'function' };
  // Node takes pg-cloudflare's stub, as pg expects outside workerd.
  const IN_NODE = { ...IN_WORKERD, socket: 'undefined', sockets: 'none' };

  it('bundles them for an API function and a server page, which run in workerd and on the Node server', async () => {
    const app = await buildApp({
      ...PG_LIKE,
      'src/lib/use.ts': USE,
      'src/api/db.ts': "import { readAll } from '../lib/use';\nexport async function GET() { return readAll(); }\n",
      'src/pages/db.tsx': `import { useLoaderData } from '@celsian/vura-core';
import { readAll } from '../lib/use';
export const page = { mode: 'server' };
export async function loader() { return readAll(); }
export default function Db() { return <main>DB:{JSON.stringify(useLoaderData())}</main>; }
`,
    });
    expect(app.warnings).toEqual([]);
    expect(readManifest(app.dist).functions?.map(fn => fn.name)).toEqual(['vura_pages']);
    const pageText = (html: string) => html.replaceAll('&quot;', '"');
    await withFunction('api_db', async (mf) => {
      const res = await mf.dispatchFetch('https://app.example/api/db');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(IN_WORKERD);
    }, app.dist);
    await withFunction('vura_pages', async (mf) => {
      const res = await mf.dispatchFetch('https://app.example/db');
      expect(res.status).toBe(200);
      expect(pageText(await res.text())).toContain(`DB:${JSON.stringify(IN_WORKERD)}`);
    }, app.dist);
    const [api, page] = await nodeFetch(app.dist, ['/api/db', '/db']);
    expect(api).toEqual({ status: 200, body: JSON.stringify(IN_NODE) });
    expect(page!.status).toBe(200);
    expect(pageText(page!.body)).toContain(`DB:${JSON.stringify(IN_NODE)}`);
  }, 90_000);

  it('gives a require() of every built-in workerd provides what Node would', async () => {
    const app = await buildApp({
      'node_modules/requires-all/package.json': JSON.stringify({ name: 'requires-all', main: 'index.js' }),
      'node_modules/requires-all/index.js': `module.exports = {\n${WORKER_NODE_BUILTINS.map(name => `  ${JSON.stringify(name)}: typeof require(${JSON.stringify(name)}),`).join('\n')}\n};\n`,
      'src/api/all.ts': "import all from 'requires-all';\nexport async function GET() { return all; }\n",
    });
    expect(app.warnings).toEqual([]);
    await withFunction('api_all', async (mf) => {
      const res = await mf.dispatchFetch('https://app.example/api/all');
      expect(res.status).toBe(200);
      const types = await res.json() as Record<string, string>;
      expect(Object.keys(types)).toEqual([...WORKER_NODE_BUILTINS]);
      // Node's require() gives an object or, for events, a class. Never undefined.
      for (const name of WORKER_NODE_BUILTINS) expect([name, types[name]]).toEqual([name, expect.stringMatching(/^(object|function)$/)]);
      expect(types.events).toBe('function');
    }, app.dist);
  }, 90_000);

  it("gives Prisma's client __dirname and __filename in a Node bundle, and other code neither", async () => {
    const dedicated = "export const route = { compute: { class: 'dedicated' } };\n";
    const runtime = "module.exports = [__dirname, eval('__dirname'), __filename, eval('__filename')];\n";
    const app = await buildApp({
      // As Prisma 4 to 6 generate it: the client reads the names, and before it its runtime, in version 5 in an eval.
      'node_modules/prisma-six/package.json': JSON.stringify({ name: 'prisma-six', main: 'index.js' }),
      'node_modules/prisma-six/index.js': "const runtime = require('./runtime/library.js');\nmodule.exports = [...runtime, __dirname];\n",
      'node_modules/prisma-six/runtime/library.js': runtime,
      'node_modules/prisma-six/runtime/library.d.ts': '',
      'src/api/names.ts': `import names from 'prisma-six';\n${dedicated}export async function GET() { return { names }; }\n`,
      // A module that declares the names itself keeps its own.
      'src/api/own.ts': `import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename) + '#own';
${dedicated}export async function GET() { return { own: __dirname }; }
`,
    });
    const server = join(realpathSync(app.dist), 'server');
    const [all, own] = await nodeFetch(app.dist, ['/api/names', '/api/own']);
    expect(all).toEqual({ status: 200, body: JSON.stringify({ names: [server, server, join(server, 'entry.js'), join(server, 'entry.js'), server] }) });
    expect(own).toEqual({ status: 200, body: JSON.stringify({ own: `${server}#own` }) });

    // Code that takes a missing __dirname as a sign of an ES module works without the names. Prisma 7 needs neither.
    const other = await buildApp({
      'node_modules/prisma-seven/package.json': JSON.stringify({ name: 'prisma-seven', main: 'runtime/client.js' }),
      'node_modules/prisma-seven/runtime/client.js': "module.exports = 'seven';\n",
      'node_modules/prisma-seven/runtime/client.d.ts': '',
      'src/api/root.ts': `import seven from 'prisma-seven';
const loading = typeof __dirname;
${dedicated}export async function GET() { return { seven, names: [loading, typeof __dirname, typeof __filename] }; }
`,
    });
    const none = { seven: 'seven', names: ['undefined', 'undefined', 'undefined'] };
    expect(await nodeFetch(other.dist, ['/api/root'])).toEqual([{ status: 200, body: JSON.stringify(none) }]);

    // `vura dev`, then `vura tasks run`, which load their bundles into this process.
    const inDev = async (root: string, file: string) => importBundle(root, file, (await createDevBundler(realpathSync(root)).server([file])).get(file)!.text);
    const answer = async (module: Record<string, unknown>) => (module.GET as () => Promise<unknown>)();
    const forget = () => { for (const name of ['__dirname', '__filename']) Reflect.deleteProperty(globalThis, name); };
    try {
      for (const load of [inDev, importRouteModule]) {
        expect(await answer(await load(other.root, 'src/api/root.ts'))).toEqual(none);
        expect(await answer(await load(app.root, 'src/api/names.ts'))).toEqual({ names: expect.arrayContaining([expect.stringContaining(realpathSync(app.root))]) });
        forget();
      }
    } finally {
      forget();
    }
  }, 120_000);

  it("puts the query engine of Prisma's client beside the server bundle, also from the build cache", async () => {
    const route = (from: string) => `import client from '${from}';
export const route = { compute: { class: 'dedicated' } };
export async function GET() { return { engine: client.engine }; }
`;
    const app = await buildApp({
      'src/generated/six/index.js': `const { readFileSync } = require('node:fs');
const { join } = require('node:path');
require('./runtime/library.js');
exports.engine = readFileSync(join(__dirname, 'schema.prisma'), 'utf8') + readFileSync(join(__dirname, 'libquery_engine-linux.so.node'), 'utf8');
`,
      'src/generated/six/package.json': JSON.stringify({ type: 'commonjs' }),
      'src/generated/six/runtime/library.js': 'exports.folder = __dirname;\n',
      'src/generated/six/runtime/library.d.ts': '',
      'src/generated/six/schema.prisma': 'schema and ',
      'src/generated/six/libquery_engine-linux.so.node': 'engine',
      'src/generated/six/query-engine-linux': 'binary',
      'src/generated/six/query_engine_bg.wasm': 'for Workers',
      // The generator prisma-client of Prisma 6 writes TypeScript, and no schema.
      'src/generated/new/client.ts': "export default { engine: 'new' };\n",
      'src/generated/new/libquery_engine-new.so.node': 'engine',
      // Prisma 7 has no engine file. Nothing of it is needed.
      'src/generated/seven/index.js': "exports.engine = 'none';\n",
      'src/generated/seven/package.json': JSON.stringify({ type: 'commonjs' }),
      'src/generated/seven/schema.prisma': 'of seven',
      'src/api/six.ts': route('../generated/six/index.js'),
      'src/api/seven.ts': route('../generated/seven/index.js'),
      'src/api/new.ts': route('../generated/new/client'),
    });
    const server = join(app.dist, 'server');
    const engines = () => readdirSync(server).filter(name => /prisma|query|package|six|seven/.test(name)).sort();
    const beside = ['libquery_engine-linux.so.node', 'libquery_engine-new.so.node', 'package.json', 'query-engine-linux', 'schema.prisma'];
    expect(engines()).toEqual(beside);
    // node:22-slim has no OpenSSL and no CA list, which an engine needs.
    expect(readFileSync(join(app.dist, 'Dockerfile'), 'utf8')).toMatch(/^FROM node:22-slim\nRUN .*install .*ca-certificates openssl\nWORKDIR/m);
    // As in an image made from dist: the project's folder is not there.
    renameSync(join(app.root, 'src/generated'), join(app.root, 'away'));
    expect((await nodeFetch(app.dist, ['/api/six', '/api/seven'])).map(({ body }) => body)).toEqual(['{"engine":"schema and engine"}', '{"engine":"none"}']);
    renameSync(join(app.root, 'away'), join(app.root, 'src/generated'));
    rmSync(app.dist, { recursive: true });
    // A stage is saved again only when it was not taken from the cache.
    const saved = () => statSync(join(app.root, '.vura/cache/build/server-modules.json')).mtimeMs;
    const before = saved();
    await buildIn(app.root);
    expect([saved(), engines()]).toEqual([before, beside]);
    rmSync(join(app.root, 'src/api/six.ts'));
    rmSync(join(app.root, 'src/api/new.ts'));
    await buildIn(app.root);
    expect(engines()).toEqual(['package.json']);
    expect(readFileSync(join(app.dist, 'Dockerfile'), 'utf8')).not.toContain('openssl');
  }, 90_000);

  it('bundles the npm packages imported as punycode/, string_decoder/ and process/, for Workers and the Node server', async () => {
    const app = await buildApp({
      // tr46 4+ does require('punycode/'), readable-stream 2 and 3
      // require('string_decoder/'), readable-stream 4 require('process/'):
      // the npm package, never the built-in of the same name.
      'node_modules/punycode/package.json': JSON.stringify({ name: 'punycode', main: 'punycode.js' }),
      'node_modules/punycode/punycode.js': "module.exports = { from: 'npm punycode' };\n",
      'node_modules/string_decoder/package.json': JSON.stringify({ name: 'string_decoder', main: 'lib/string_decoder.js' }),
      'node_modules/string_decoder/lib/string_decoder.js': "exports.from = 'npm string_decoder';\n",
      'node_modules/process/package.json': JSON.stringify({ name: 'process', main: 'browser.js' }),
      'node_modules/process/browser.js': "module.exports = { from: 'npm process' };\n",
      'node_modules/tr46-like/package.json': JSON.stringify({ name: 'tr46-like', main: 'index.js' }),
      'node_modules/tr46-like/index.js': [
        "const punycode = require('punycode/');",
        "const { from: decoder } = require('string_decoder/');",
        "const shim = require('process/');",
        "module.exports = { punycode: punycode.from, decoder, process: shim.from, builtin: typeof require('punycode').toASCII };",
        '',
      ].join('\n'),
      'src/api/idna.ts': "import idna from 'tr46-like';\nexport async function GET() { return idna; }\n",
    });
    expect(app.warnings).toEqual([]);
    const expected = { punycode: 'npm punycode', decoder: 'npm string_decoder', process: 'npm process', builtin: 'function' };
    await withFunction('api_idna', async (mf) => {
      const res = await mf.dispatchFetch('https://app.example/api/idna');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(expected);
    }, app.dist);
    // dist alone: the Node server must not need these packages at run time.
    for (const name of ['punycode', 'string_decoder', 'process', 'tr46-like']) rmSync(join(app.root, 'node_modules', name), { recursive: true });
    const [api] = await nodeFetch(app.dist, ['/api/idna']);
    expect(api).toEqual({ status: 200, body: JSON.stringify(expected) });
  }, 90_000);

  it('gives a require() of a package with a CommonJS main and an ES module the CommonJS build, as Node does', async () => {
    const app = await buildApp({
      // node-fetch 2's shape: no `exports`, a CommonJS `main` and an ES
      // `module`, required from a CommonJS dependency.
      'node_modules/dualpkg/package.json': JSON.stringify({ name: 'dualpkg', main: 'index.js', module: 'esm/index.mjs' }),
      'node_modules/dualpkg/index.js': "module.exports = function greet() { return 'cjs'; };\n",
      'node_modules/dualpkg/esm/index.mjs': "export default function greet() { return 'esm'; }\n",
      'node_modules/caller/package.json': JSON.stringify({ name: 'caller', main: 'index.js' }),
      'node_modules/caller/index.js': "const greet = require('dualpkg');\nmodule.exports = () => greet();\n",
      'src/api/dual.ts': "import call from 'caller';\nexport async function GET() { return { greeting: call() }; }\n",
      'src/pages/dual.tsx': `import { useLoaderData } from '@celsian/vura-core';
import call from 'caller';
export const page = { mode: 'server' };
export async function loader() { return { greeting: call() }; }
export default function Dual() { return <main>GREETING:{useLoaderData().greeting}</main>; }
`,
    });
    expect(app.warnings).toEqual([]);
    await withFunction('api_dual', async (mf) => {
      const res = await mf.dispatchFetch('https://app.example/api/dual');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ greeting: 'cjs' });
    }, app.dist);
    await withFunction('vura_pages', async (mf) => {
      const res = await mf.dispatchFetch('https://app.example/dual');
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('GREETING:cjs');
    }, app.dist);
    const [api] = await nodeFetch(app.dist, ['/api/dual']);
    expect(api).toEqual({ status: 200, body: JSON.stringify({ greeting: 'cjs' }) });
  }, 90_000);

  it('bundles ws into an API function, as it does into the pages function', async () => {
    const app = await buildApp({
      'src/api/socket.ts': "import WebSocket from 'ws';\nexport async function GET() { return { ws: typeof WebSocket, open: WebSocket.OPEN }; }\n",
    }, ['ws']);
    await withFunction('api_socket', async (mf) => {
      const res = await mf.dispatchFetch('https://app.example/api/socket');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ws: 'function', open: 1 });
    }, app.dist);
  }, 90_000);

  it("places on dedicated compute a Prisma client no Worker can load, and keeps every other in a Worker", async () => {
    const get = (from: string) => `import { name } from '${from}';\nexport async function GET() { return { name }; }\n`;
    const client = (name: string, worker: string, node = '') => ({
      [`node_modules/${name}/package.json`]: JSON.stringify({ name, exports: { '.': { workerd: './wasm.js', default: './index.js' }, './edge': './edge.js', './runtime/client': './runtime/client.mjs', './runtime/*': './runtime/*' } }),
      [`node_modules/${name}/wasm.js`]: worker,
      [`node_modules/${name}/index.js`]: `${node}exports.name = 'client in ' + typeof __dirname;\n`,
    });
    // With an output folder of its own, prisma-client-js writes this and copies its runtime there.
    const output = (dir: string, runtime: string, code: string, more = '') => ({
      [`${dir}/index.js`]: `exports.name = require('./runtime/${runtime}').name;\n${more}`,
      [`${dir}/package.json`]: JSON.stringify({ type: 'commonjs' }),
      [`${dir}/schema.prisma`]: '',
      [`${dir}/runtime/${runtime}`]: code,
      [`${dir}/runtime/index-browser.js`]: '',
    });
    const app = await buildApp({
      // Prisma 6 and 7 take wasm.js for workerd. esbuild has no loader for the engine in it, and the whole build failed.
      ...client('@prisma/client', "module.exports = { name: import('./query_engine_bg.wasm') };\n", "require('./runtime/library.js');\n"),
      'node_modules/@prisma/client/query_engine_bg.wasm': '',
      'node_modules/@prisma/client/edge.js': "exports.name = 'edge';\n",
      'node_modules/@prisma/client/runtime/library.js': "exports.name = 'library in ' + __dirname.length;\n",
      'node_modules/@prisma/client/runtime/library.d.ts': '',
      'node_modules/@prisma/client/runtime/client.mjs': "import { fileURLToPath } from 'node:url';\nexport const name = 'client in ' + typeof fileURLToPath(import.meta.url);\n",
      'node_modules/@prisma/client/runtime/index-browser.js': '',
      'src/generated/client.ts': "export { name } from '@prisma/client/runtime/library.js';\n",
      ...output('src/output/five', 'binary.js', "exports.name = 'own binary in ' + typeof __dirname.length;\n"),
      'src/output/five/runtime/library.d.ts': '',
      ...output('src/output/six', 'client.js', "exports.name = 'six';\n", 'const config = {};\nconfig.dirname = __dirname;\n'),
      'src/output/six/runtime/library.d.ts': '',
      ...client('other-engine', "module.exports = { name: import('./other.wasm?module') };\n"),
      'node_modules/other-engine/other.wasm': '',
      'src/api/other.ts': get('other-engine'),
      'src/api/db.ts': get('@prisma/client'),
      'src/api/generated.ts': get('../generated/client'),
      'src/api/seven.ts': get('@prisma/client/runtime/client'),
      'src/api/five.ts': get('../output/five/index.js'),
      'src/api/six.ts': get('../output/six/index.js'),
      'src/pages/db.tsx': "import { name } from '../generated/client';\nexport const page = { mode: 'server' };\nexport default function Db() { return <main>PAGE:{name}</main>; }\n",

      // These run in a Worker, whatever their names say.
      'src/api/edge.ts': get('@prisma/client/edge'),
      // Generated with --no-engine, for Accelerate: the same package, and nothing in it needs Node.
      ...client('accelerate-client', "exports.name = 'no engine';\n"),
      'src/api/accelerate.ts': get('accelerate-client'),
      // Of Prisma 7: a query fails in a Worker, an enum or a Decimal does not.
      ...output('src/output/seven', 'client.js', "exports.name = 'enum';\n"),
      'src/api/enum.ts': get('../output/seven/index.js'),
      // An app's own ./runtime/, also beside its schema.
      'src/db/schema.prisma': '',
      'src/db/runtime/client.ts': "export const mine = 'mi';\n",
      'src/db/runtime/library.js': "export const name = 'ne';\n",
      'src/db/index.ts': "import { mine } from './runtime/client';\nimport { name as rest } from './runtime/library.js';\nexport const name = mine + rest;\n",
      'src/api/mine.ts': get('../db/index'),
      // A name in .wasm that is JavaScript, and a file that is not there.
      'node_modules/engine/package.json': JSON.stringify({ name: 'engine', main: 'index.js', imports: { '#engine.wasm': './engine.js' } }),
      'node_modules/engine/index.js': "exports.name = require('#engine.wasm');\ntry { exports.name = require('./faster.wasm'); } catch {}\n",
      'node_modules/engine/engine.js': "module.exports = 'plain engine';\n",
      'src/api/engine.ts': get('engine'),
    });
    const inWorker = { edge: 'edge', accelerate: 'no engine', enum: 'enum', mine: 'mine', engine: 'plain engine' };
    const onServer = { db: 'client in string', generated: null, other: null, seven: 'client in string', five: 'own binary in number', six: 'six' };
    expect(Object.fromEntries(readManifest(app.dist).api.map(route => [route.urlPattern.slice('/api/'.length), route.kind]))).toEqual({
      ...Object.fromEntries(Object.keys(inWorker).map(name => [name, 'serverless'])),
      ...Object.fromEntries(Object.keys(onServer).map(name => [name, 'hot'])),
    });
    const warnings = app.warnings.join('\n');
    expect(warnings).toContain('/api/db needs ./query_engine_bg.wasm (node_modules/@prisma/client/wasm.js); /api/five needs ./runtime/binary.js (src/output/five/index.js); ' +
      '/api/generated needs @prisma/client/runtime/library.js (src/generated/client.ts); /api/other needs ./other.wasm?module (node_modules/other-engine/wasm.js); /api/seven needs @prisma/client/runtime/client (src/api/seven.ts); ' +
      '/api/six needs ./runtime/client.js (src/output/six/index.js). The Node server serves them.');
    expect(warnings).toContain('src/pages/db.tsx stays on the hot server: @prisma/client/runtime/library.js is not available in a Worker function: it needs Node');
    for (const [name, body] of Object.entries(inWorker)) {
      await withFunction(`api_${name}`, async (mf) => {
        expect(await (await mf.dispatchFetch(`https://app.example/api/${name}`)).json()).toEqual({ name: body });
      }, app.dist);
    }
    const answers = await nodeFetch(app.dist, [...Object.keys(onServer).map(name => `/api/${name}`), '/db']);
    expect(answers.map(({ status }) => status)).toEqual([200, 200, 200, 200, 200, 200, 200]);
    for (const [index, name] of Object.values(onServer).entries()) if (name) expect(answers[index]!.body).toBe(JSON.stringify({ name }));
    expect(answers[6]!.body).toContain('PAGE:library in');
  }, 90_000);

  it("keeps in a Worker what imports Prisma's client and uses nothing of it: esbuild drops it from the bundle", async () => {
    const page = (from: string, use: string) => `import { ${use} } from '${from}';\nexport const page = { mode: 'server' };\nexport default function P() { return <main>GOT:{${use}(1)}</main>; }\n`;
    const files = {
      // Every client of Prisma 4 to 7 says sideEffects: false, and so does the one it generates.
      'node_modules/@prisma/client/package.json': JSON.stringify({ name: '@prisma/client', main: 'index.js', sideEffects: false }),
      'node_modules/@prisma/client/index.js': "exports.Role = require('./runtime/library.js').Decimal;\n",
      'node_modules/@prisma/client/runtime/library.js': 'exports.Decimal = class { folder = __dirname; };\n',
      'node_modules/@prisma/client/runtime/library.d.ts': '',
      'node_modules/@prisma/client/runtime/index-browser.js': '',
      'src/lib/money.ts': "import { Decimal } from '@prisma/client/runtime/library';\nexport const isDecimal = (n: unknown) => String(n instanceof Decimal);\nexport const format = (n: number) => n.toFixed(2);\n",
      'src/lib/index.ts': "export { Role } from '@prisma/client';\nexport { Decimal } from '@prisma/client/runtime/library';\nexport { format } from './money';\n",
      'src/api/helper.ts': "import { format } from '../lib/money';\nexport async function GET() { return { got: format(1) }; }\n",
      'src/api/index-file.ts': "import { format } from '../lib';\nexport async function GET() { return { got: format(1) }; }\n",
      'src/pages/helper.tsx': page('../lib/money', 'format'),
      'src/pages/index-file.tsx': page('../lib', 'format'),
      'src/actions/save.ts': "import { format } from '../lib';\nexport async function save() { return format(1); }\n",
      'src/middleware.ts': "import { format } from './lib';\nexport default function middleware() { format(1); }\n",
    };
    const app = await buildApp(files);
    expect(app.warnings.join('\n')).not.toContain('it needs Node');
    expect(readManifest(app.dist).functions?.map(fn => fn.kind).sort()).toEqual(['actions', 'middleware', 'pages']);
    for (const name of ['helper', 'index-file']) {
      await withFunction(`api_${name}`, async (mf) => {
        expect(await (await mf.dispatchFetch(`https://app.example/api/${name}`)).json()).toEqual({ got: '1.00' });
      }, app.dist);
    }
    await withFunction('vura_pages', async (mf) => {
      for (const name of ['helper', 'index-file']) expect(await (await mf.dispatchFetch(`https://app.example/${name}`)).text()).toContain('GOT:1.00');
    }, app.dist);

    // The same files, used: only what holds the client leaves, and the pages beside it stay.
    writeFileSync(join(app.root, 'src/api/helper.ts'), files['src/api/helper.ts'].replaceAll('format', 'isDecimal'));
    writeFileSync(join(app.root, 'src/pages/helper.tsx'), page('../lib/money', 'isDecimal'));
    const used = await buildIn(app.root);
    expect(used.warnings.join('\n')).toContain('/api/helper needs @prisma/client/runtime/library (src/lib/money.ts)');
    expect(used.warnings.join('\n')).toContain('src/pages/helper.tsx stays on the hot server: @prisma/client/runtime/library is not available in a Worker function: it needs Node (src/lib/money.ts)');
    const manifest = readManifest(used.dist);
    expect(Object.fromEntries(manifest.api.map(route => [route.urlPattern, route.kind]))).toEqual({ '/api/helper': 'hot', '/api/index-file': 'serverless' });
    expect(manifest.functions?.find(fn => fn.kind === 'pages')?.routes.map(route => route.pattern)).toEqual(['/index-file']);
  }, 90_000);

  it('places on dedicated compute an API route or task needing a built-in workerd lacks, and warns again from the cache', async () => {
    const app = await buildApp({
      'node_modules/agent-like/package.json': JSON.stringify({ name: 'agent-like', main: 'index.js' }),
      'node_modules/agent-like/index.js': "module.exports = typeof require('_http_agent');\n",
      // node:sqlite would do too, but Node 20 lacks it and the Node server must start here.
      'src/api/http.ts': "import { Agent } from 'node:_http_agent';\nexport async function GET() { return { agent: typeof Agent }; }\n",
      'src/api/agent.ts': "import agent from 'agent-like';\nexport const route = { kind: 'task' };\nexport async function POST() { return { agent }; }\n",
      'src/api/fine.ts': 'export async function GET() { return { fine: true }; }\n',
    });
    // The summary counts the built manifest, as the route table does.
    expect(app.logs).toContain('  Found 3 API routes');
    expect(app.logs).toContain('  API routes: 1 serverless, 1 hot, 1 task');
    const warning = '[vura] These need something workerd does not provide under nodejs_compat, so they run on dedicated compute instead of as Worker functions: ' +
      'task /api/agent needs node:_http_agent (node_modules/agent-like/index.js); /api/http needs node:_http_agent (src/api/http.ts). The Node server serves them.';
    expect(app.warnings).toEqual([warning]);

    const check = async () => {
      const manifest = readManifest(app.dist);
      const route = (pattern: string) => manifest.api.find(r => r.urlPattern === pattern)!;
      expect(route('/api/http')).toMatchObject({ kind: 'hot', config: { compute: { class: 'dedicated' } } });
      expect(route('/api/http').config.compute).toEqual({ class: 'dedicated' });
      expect(route('/api/agent')).toMatchObject({ kind: 'task', config: { compute: { class: 'dedicated' } } });
      expect(route('/api/fine')).toMatchObject({ kind: 'serverless', config: { compute: { class: 'function' } } });
      // No function that would throw at upload is left for a host to find.
      expect(existsSync(join(app.dist, 'functions', 'api_http'))).toBe(false);
      expect(existsSync(join(app.dist, 'functions', 'task_api_agent'))).toBe(false);
      expect(existsSync(join(app.dist, 'functions', 'api_fine', 'index.js'))).toBe(true);
      // The hot deploy templates come with the hot route.
      expect(existsSync(join(app.dist, 'Dockerfile'))).toBe(true);
    };
    await check();
    await withFunction('api_fine', async (mf) => {
      expect(await (await mf.dispatchFetch('https://app.example/api/fine')).json()).toEqual({ fine: true });
    }, app.dist);
    const [http] = await nodeFetch(app.dist, ['/api/http']);
    expect(http).toEqual({ status: 200, body: JSON.stringify({ agent: 'function' }) });

    // A cached build restores the functions stage, and places and warns the same.
    const cacheDir = join(app.root, '.vura', 'cache', 'build');
    expect(existsSync(join(cacheDir, 'functions.json'))).toBe(true);
    // The save finished before the prune: the stage holds the skipped route's
    // output, and no half-copied stage is left behind.
    expect(existsSync(join(cacheDir, 'functions', 'api_http', 'route.js'))).toBe(true);
    expect(readdirSync(cacheDir).filter(name => name.startsWith('.functions.tmp-'))).toEqual([]);
    expect((await buildIn(app.root)).warnings).toEqual([warning]);
    await check();
  }, 90_000);

  it('places every API route on dedicated compute when the hooks file needs a built-in workerd lacks, in one warning naming it', async () => {
    const app = await buildApp({
      'src/api/_hooks.ts': "import { Agent } from 'node:_http_agent';\nexport const onRequest = [() => { void Agent; }];\n",
      'src/api/a.ts': 'export async function GET() { return { a: true }; }\n',
      'src/api/b.ts': 'export async function GET() { return { b: true }; }\n',
      'src/api/job.ts': "export const route = { kind: 'task' };\nexport async function POST() { return { job: true }; }\n",
    });
    expect(app.warnings).toEqual([
      '[vura] The hooks file src/api/_hooks.ts needs node:_http_agent (src/api/_hooks.ts), which workerd does not provide under nodejs_compat. ' +
      'The hooks run before every API route, so every API route runs on dedicated compute instead of as a Worker function: /api/a, /api/b. The Node server serves them.',
    ]);
    const manifest = readManifest(app.dist);
    for (const pattern of ['/api/a', '/api/b']) {
      expect(manifest.api.find(r => r.urlPattern === pattern)).toMatchObject({ kind: 'hot', config: { compute: { class: 'dedicated' } } });
      expect(existsSync(join(app.dist, 'functions', pattern.slice(1).replaceAll('/', '_')))).toBe(false);
    }
    // Tasks run without the hooks, so the task stays a Worker function.
    expect(manifest.api.find(r => r.urlPattern === '/api/job')).toMatchObject({ kind: 'task', config: { compute: { class: 'function' } } });
    expect(existsSync(join(app.dist, 'functions', 'task_api_job', 'index.js'))).toBe(true);
    const [a] = await nodeFetch(app.dist, ['/api/a']);
    expect(a).toEqual({ status: 200, body: JSON.stringify({ a: true }) });
  }, 90_000);

  it('leaves those routes to the Lambda adapter, which bundles each one for Node, with the hooks file too', async () => {
    const lambdaConfig = `import { lambdaAdapter } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL('../../adapter-lambda/dist/index.js', import.meta.url))).href)};
export default { adapter: lambdaAdapter() };
`;
    const lambdaFunctions = (distDir: string) => readdirSync(join(distDir, 'lambda'), { withFileTypes: true })
      .filter(entry => entry.isDirectory() && existsSync(join(distDir, 'lambda', entry.name, 'index.js')))
      .map(entry => entry.name).sort();

    const own = await buildApp({
      'vura.config.js': lambdaConfig,
      'src/api/http.ts': "import { Agent } from 'node:_http_agent';\nexport async function GET() { return { agent: typeof Agent }; }\n",
      'src/api/fine.ts': 'export async function GET() { return { fine: true }; }\n',
    });
    expect(own.warnings).toEqual([
      '[vura] This needs something workerd does not provide under nodejs_compat, so its Worker function in dist/functions throws when it starts: ' +
      '/api/http needs node:_http_agent (src/api/http.ts). The lambda adapter gets it as before, and the Node server serves it.',
    ]);
    expect(lambdaFunctions(own.dist)).toEqual(['api_fine_get', 'api_http_get']);
    expect(readManifest(own.dist).api.find(r => r.urlPattern === '/api/http')).toMatchObject({ kind: 'serverless', config: { compute: { class: 'function' } } });
    expect(existsSync(join(own.dist, 'functions', 'api_http', 'index.js'))).toBe(true);

    const hooks = await buildApp({
      'vura.config.js': lambdaConfig,
      'src/api/_hooks.ts': "import { Agent } from 'node:_http_agent';\nexport const onRequest = [() => { void Agent; }];\n",
      'src/api/a.ts': 'export async function GET() { return { a: true }; }\n',
      'src/api/b.ts': 'export async function GET() { return { b: true }; }\n',
    });
    expect(hooks.warnings).toEqual([
      '[vura] The hooks file src/api/_hooks.ts needs node:_http_agent (src/api/_hooks.ts), which workerd does not provide under nodejs_compat. ' +
      'The hooks run before every API route, so every API function in dist/functions throws when it starts: /api/a, /api/b. ' +
      'The lambda adapter gets them as before, and the Node server serves them.',
    ]);
    expect(lambdaFunctions(hooks.dist)).toEqual(['api_a_get', 'api_b_get']);
    expect(readManifest(hooks.dist).api.every(r => r.kind === 'serverless')).toBe(true);
  }, 90_000);
});
