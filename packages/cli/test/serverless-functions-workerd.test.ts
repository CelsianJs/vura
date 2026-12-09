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
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { buildCommand } from '../src/commands/build.js';
import { WORKER_NODE_BUILTINS } from '../../core/src/function-build.js';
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

/** The platform uploads with nodejs_compat. The date is pinned so the test does not drift with the calendar. */
const WORKER = { compatibilityDate: '2026-11-01', compatibilityFlags: ['nodejs_compat'] };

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

/** Scaffold `files` into a fresh project, run `vura build` there, and return its dist and each warning printed. */
async function buildApp(files: Record<string, string>): Promise<{ dist: string; warnings: string[] }> {
  const root = mkdtempSync(join(tmpdir(), 'vura-serverless-functions-'));
  roots.add(root);
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(fileURLToPath(new URL('../node_modules/what-framework', import.meta.url)), join(root, 'node_modules/what-framework'), 'junction');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  const cwd = process.cwd();
  const { log, warn } = console;
  const warnings: string[] = [];
  process.chdir(root);
  console.log = () => {};
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try {
    await buildCommand([]);
  } finally {
    console.log = log;
    console.warn = warn;
    process.chdir(cwd);
  }
  return { dist: join(root, 'dist'), warnings };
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
    await withFunction('vura_actions', async (mf) => {
      const res = await mf.dispatchFetch('https://app.example/__vura/action', {
        method: 'POST',
        headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-vura-action': 'greet#greet' },
        body: JSON.stringify({ args: ['x'.repeat(20 * 1024 * 1024)] }),
      });
      expect(res.status).toBe(413);
      expect(await res.json()).toMatchObject({ statusCode: 413, code: 'PAYLOAD_TOO_LARGE', error: expect.stringContaining('1048576 byte limit') });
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
    const app = await buildApp({
      'src/pages/ok.tsx': "export const page = { mode: 'server' };\nexport default function Ok() { return <p>OK-PAGE</p>; }\n",
      'src/pages/sqlite.tsx': `import { DatabaseSync } from 'node:sqlite';
export const page = { mode: 'server' };
export async function loader() { return { open: typeof DatabaseSync }; }
export default function Sqlite() { return <p>SQLITE</p>; }
`,
      'src/pages/codegen.tsx': `export const page = { mode: 'server' };
export async function loader() { return { n: new Function('return 1')() }; }
export default function Codegen() { return <p>CODEGEN</p>; }
`,
      // Compiled while the module loads, as a schema validator compiles its
      // schemas: workerd would refuse the whole upload.
      'src/lib/compiled.ts': "export const isString = new Function('value', 'return typeof value === \"string\"');\n",
      'src/pages/schema.tsx': `import { isString } from '../lib/compiled';
export const page = { mode: 'server' };
export default function Schema() { return <p>{String(isString('x'))}</p>; }
`,
    });
    const manifest = readManifest(app.dist);
    expect(manifest.functions).toEqual([{ name: 'vura_pages', kind: 'pages', routes: [{ pattern: '/ok', methods: ['GET', 'HEAD'] }] }]);
    for (const pattern of ['/sqlite', '/codegen', '/schema']) expect(placementOf(manifest, pattern)).toEqual({ placement: 'dedicated' });

    expect(app.warnings).toHaveLength(1);
    expect(app.warnings[0]).toContain('src/pages/sqlite.tsx');
    expect(app.warnings[0]).toContain('node:sqlite');
    expect(app.warnings[0]).toContain('src/pages/codegen.tsx');
    expect(app.warnings[0]).toContain('src/pages/schema.tsx');
    expect(app.warnings[0]).toContain('src/lib/compiled.ts');
    expect(app.warnings[0]).not.toContain('src/pages/ok.tsx');

    await withFunction('vura_pages', async (mf) => {
      const res = await mf.dispatchFetch('https://app.example/ok');
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('OK-PAGE');
    }, app.dist);
    const entry = readFileSync(join(app.dist, 'server', 'entry.source.mjs'), 'utf8');
    for (const pattern of ['/sqlite', '/codegen', '/schema']) expect(entry).toContain(JSON.stringify(pattern));
  }, 60_000);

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

  it('runs API functions without middleware a Worker cannot load, and says so in the manifest', async () => {
    const app = await buildApp({
      'src/middleware.ts': `import { DatabaseSync } from 'node:sqlite';
export const config = { matcher: ['/dashboard/:path*'] };
export default function middleware(ctx) {
  if (!DatabaseSync) return ctx.deny();
}
`,
      'src/api/public.ts': 'export async function GET() { return { public: true }; }\n',
      'src/pages/dashboard.tsx': "export const page = { mode: 'server' };\nexport default function Dashboard() { return <p>DASH</p>; }\n",
    });
    expect(app.warnings).toHaveLength(1);
    expect(app.warnings[0]).toContain('src/middleware.ts');
    expect(app.warnings[0]).toContain('node:sqlite');
    const manifest = readManifest(app.dist);
    expect(manifest.functions).toEqual([]);
    expect(resolveMiddlewarePlacement(manifest)).toBe('dedicated');
    expect(placementOf(manifest, '/dashboard')).toEqual({ placement: 'dedicated' });
    for (const name of ['vura_pages', 'vura_middleware']) expect(existsSync(join(app.dist, 'functions', name))).toBe(false);
    // As API functions did before they ran middleware, rather than refusing
    // every request, including ones the matcher never covered.
    await withFunction('api_public', async (mf) => {
      const res = await mf.dispatchFetch('https://app.example/api/public');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ public: true });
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
