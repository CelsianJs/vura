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
import { parseManifest, resolvePagePlacement, type RouteManifest } from '../../contract/src/index.js';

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

const FILES: Record<string, string> = {
  'src/pages/_layout.tsx': `export default function Layout({ children }) {
  return <div class="shell">{children}</div>;
}
`,
  // Server-rendered, per request, with a loader: the serverless case.
  'src/pages/posts/[slug].tsx': `import { useLoaderData } from '@celsian/vura-core';
export const page = { mode: 'server', title: 'Post' };
export async function loader({ params }) {
  return { slug: params.slug, at: Date.now() };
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
  // Prerendered at build time: belongs on static storage, not in a function.
  'src/pages/about.tsx': `export const page = { mode: 'hybrid', title: 'About' };
export default function About() { return <main><h1>ABOUT-HYBRID</h1></main>; }
`,
  'src/middleware.ts': `export const config = { matcher: ['/posts/:slug', '/api/:path*', '/about'] };
export default function middleware(ctx) {
  if (ctx.pathname === '/posts/private') return ctx.redirect('/login');
  ctx.headers.set('x-mw', 'ran:' + ctx.pathname);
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

/** Scaffold `files` into a fresh project, run `vura build` there, and return its dist and warnings. */
async function buildApp(files: Record<string, string>): Promise<{ dist: string; warnings: string }> {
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
  return { dist: join(root, 'dist'), warnings: warnings.join('\n') };
}

let dist = '';

beforeAll(async () => {
  ({ dist } = await buildApp(FILES));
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
async function startFunction(name: string, from = dist): Promise<InstanceType<typeof Miniflare>> {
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
    // The platform uploads with nodejs_compat. The date is pinned here so the
    // test does not drift with the calendar.
    compatibilityDate: '2026-11-01',
    compatibilityFlags: ['nodejs_compat'],
  };
  return new Miniflare((miniflare.convertV4MiniflareOptions?.(options) ?? options) as ConstructorParameters<typeof Miniflare>[0]);
}

function readManifest(from = dist): RouteManifest {
  return parseManifest(readFileSync(join(from, 'manifest.json'), 'utf8'), { allowLegacy: true });
}

describe('vura build: serverless pages, actions and middleware', () => {
  it('lists the emitted functions in the manifest, and places each page', () => {
    const manifest = readManifest();
    expect(manifest.functions).toEqual([
      { name: 'vura_pages', kind: 'pages', routes: [{ pattern: '/posts/:slug', methods: ['GET', 'HEAD'] }] },
      { name: 'vura_actions', kind: 'actions', routes: [{ pattern: '/__vura/action', methods: ['GET', 'POST'] }] },
      { name: 'vura_middleware', kind: 'middleware', routes: [] },
    ]);
    const placement = (pattern: string) => resolvePagePlacement(manifest, manifest.pages.find(p => p.urlPattern === pattern)!);
    expect(placement('/posts/:slug')).toEqual({ placement: 'function', functionName: 'vura_pages' });
    expect(placement('/admin')).toEqual({ placement: 'dedicated' });
    expect(placement('/about')).toEqual({ placement: 'static' });
  });

  it('keeps the hybrid page prerendered and out of every function', () => {
    expect(readFileSync(join(dist, 'static', 'about', 'index.html'), 'utf8')).toContain('ABOUT-HYBRID');
    for (const file of walk(join(dist, 'functions', 'vura_pages'))) {
      expect(readFileSync(file, 'utf8')).not.toContain('ABOUT-HYBRID');
    }
  });

  it('keeps every server page, the dedicated one included, in the hot server entry', () => {
    const entry = readFileSync(join(dist, 'server', 'entry.source.mjs'), 'utf8');
    expect(entry).toContain('"/posts/:slug"');
    expect(entry).toContain('"/admin"');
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

  it('renders the server page in workerd, with its layout, loader, middleware and security headers', async () => {
    const mf = await startFunction('vura_pages');
    try {
      const res = await mf.dispatchFetch('https://app.example/posts/hello');
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(html).toContain('<div class="shell">');
      expect(html).toContain('POST:hello');
      expect(html).toContain('id="__VURA_LOADER__"');
      expect(html).toContain('<title>Post</title>');
      expect(res.headers.get('x-mw')).toBe('ran:/posts/hello');
      // The Node server marks a response middleware matched as private.
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');

      const head = await mf.dispatchFetch('https://app.example/posts/hello', { method: 'HEAD' });
      expect(head.status).toBe(200);
      await head.arrayBuffer();
    } finally {
      await mf.dispose();
    }
  });

  it('answers with the middleware response when middleware returns one', async () => {
    const mf = await startFunction('vura_pages');
    try {
      const res = await mf.dispatchFetch('https://app.example/posts/private', { redirect: 'manual' });
      expect(res.status).toBe(307);
      expect(res.headers.get('location')).toBe('/login');
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      await res.arrayBuffer();
    } finally {
      await mf.dispose();
    }
  });

  it('runs server actions in workerd behind the same-origin and CSRF checks', async () => {
    const mf = await startFunction('vura_actions');
    try {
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
    } finally {
      await mf.dispose();
    }
  });

  it('runs the middleware in front of an API function', async () => {
    const mf = await startFunction('api_hello');
    try {
      const res = await mf.dispatchFetch('https://app.example/api/hello');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(res.headers.get('x-mw')).toBe('ran:/api/hello');
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    } finally {
      await mf.dispose();
    }
  });

  it('answers the edge for a static file with the middleware decision', async () => {
    const mf = await startFunction('vura_middleware');
    try {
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
    } finally {
      await mf.dispose();
    }
  });

  it('writes no function for a project without server pages, actions or middleware', async () => {
    const bare = await buildApp({
      'src/pages/index.tsx': "export const page = { mode: 'static' };\nexport default function Home() { return <h1>HOME</h1>; }\n",
    });
    expect(readManifest(bare.dist)).not.toHaveProperty('functions');
    expect(existsSync(join(bare.dist, 'functions', '_sources'))).toBe(false);
    for (const name of ['vura_pages', 'vura_actions', 'vura_middleware']) {
      expect(existsSync(join(bare.dist, 'functions', name))).toBe(false);
    }
  }, 60_000);
});

describe('vura build: what cannot run in a Worker', () => {
  it('leaves a page that needs Node on the hot server, says why, and still builds', async () => {
    const app = await buildApp({
      'src/pages/disk.tsx': `import { readFileSync } from 'node:fs';
export const page = { mode: 'server' };
export async function loader() { return { size: readFileSync('package.json', 'utf8').length }; }
export default function Disk() { return <p>DISK</p>; }
`,
    });
    expect(app.warnings).toContain('src/pages/disk.tsx');
    expect(app.warnings).toContain('vura_pages');
    const manifest = readManifest(app.dist);
    expect(manifest).not.toHaveProperty('functions');
    expect(resolvePagePlacement(manifest, manifest.pages[0]!)).toEqual({ placement: 'dedicated' });
    expect(existsSync(join(app.dist, 'functions', 'vura_pages'))).toBe(false);
    expect(readFileSync(join(app.dist, 'server', 'entry.source.mjs'), 'utf8')).toContain('"/disk"');
  }, 60_000);

  it('makes API functions refuse requests when the middleware cannot run there, rather than skip it', async () => {
    const app = await buildApp({
      'src/middleware.ts': `import { createHash } from 'node:crypto';
export default function middleware(ctx) {
  if (createHash('sha256').update(ctx.pathname).digest('hex') === '') return ctx.deny();
}
`,
      'src/api/secret.ts': 'export async function GET() { return { secret: true }; }\n',
    });
    expect(app.warnings).toContain('src/middleware.ts');
    expect(app.warnings).toContain('503');
    const mf = await startFunction('api_secret', app.dist);
    try {
      const res = await mf.dispatchFetch('https://app.example/api/secret');
      expect(res.status).toBe(503);
      expect(await res.text()).not.toContain('secret');
    } finally {
      await mf.dispose();
    }
    // Nothing the middleware guards is listed as serverless.
    expect(readManifest(app.dist)).not.toHaveProperty('functions');
  }, 60_000);
});
