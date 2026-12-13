/**
 * `vura dev` serves public/ with the production server's policy: Cache-Control
 * from `static.publicCacheControl` (must-revalidate by default), a weak ETag
 * and Last-Modified, a 304 for a matching validator, and the same symlink
 * guard. It used to send `no-cache` with no validator, and served a symlink
 * that points outside public/.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildManifest } from '@celsian/vura-core';
import { startStandaloneServer } from '../src/commands/dev.js';

let root: string;
let outside: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'vura-dev-public-'));
  outside = mkdtempSync(join(tmpdir(), 'vura-dev-outside-'));
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(fileURLToPath(new URL('../node_modules/what-framework', import.meta.url)), join(root, 'node_modules/what-framework'), 'junction');
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ type: 'module' }) + '\n',
    'src/pages/[locale]/welcome.tsx': `export const page = { mode: 'server' };
export default function Locale({ params }) { return <main>locale:{params.locale}</main>; }`,
    'src/pages/posts/[slug].tsx': `export const page = { mode: 'hybrid' };
export function getStaticPaths() { return { paths: ['welcome','a+b'].map(slug => ({ params: { slug } })) }; }
export default function Post({ params }) { return <main>article:{params.slug}</main>; }`,
    'public/robots.txt': 'User-agent: *\n',
    'src/pages/items/[key].tsx': `import { readFileSync } from 'node:fs';
export const page = { mode: 'hybrid' };
export function getStaticPaths() {
  return { paths: [{ params: { key: readFileSync('build-only.key', 'utf8') } }] };
}
export default function Item({params}) { return <p>item:{params.key}</p>; }`,
    'src/api/item.ts': 'export function GET() { return { ok: true }; }\n',
    'src/pages/posts/[id].tsx': `export const page = { mode: 'server' };
      export default function Post({ params }) { return <p>post:{params.id}</p>; }`,
    'src/middleware.ts': `export const config = { matcher: ['/alias/:id', '/posts/:id'] };
      export default function middleware(ctx) {
        if (ctx.pathname === '/alias/file') return ctx.rewrite('/robots.txt');
        if (ctx.pathname === '/alias/api') return ctx.rewrite('/api/item');
        if (ctx.pathname.startsWith('/alias/')) return ctx.rewrite('/posts/' + ctx.params.id);
        if (ctx.params.id === 'private') return ctx.deny();
      }`,
  };
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  writeFileSync(join(outside, 'secret.txt'), 'outside public/\n');
  symlinkSync(join(outside, 'secret.txt'), join(root, 'public/leak.txt'));
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  if (outside) rmSync(outside, { recursive: true, force: true });
});

async function withDev<T>(publicCacheControl: string | undefined, fn: (base: string) => Promise<T>): Promise<T> {
  const dev = await startStandaloneServer(await buildManifest(root), { port: 0, host: '127.0.0.1', projectRoot: root, publicCacheControl });
  try {
    return await fn(`http://127.0.0.1:${dev.port}`);
  } finally {
    await dev.close();
  }
}

describe('vura dev public/ caching', () => {
  it('prefers enumerated paths over a matching locale route', async () => {
    await withDev(undefined, async base => {
      expect(await (await fetch(base + '/posts/welcome')).text()).toContain('article:welcome');
      for (const slug of ['a+b', 'a%2Bb', 'a%2bb']) {
        expect(await (await fetch(base + '/posts/' + slug)).text()).toContain('article:a+b');
      }
      expect(await (await fetch(base + '/fr/welcome')).text()).toContain('locale:fr');
    });
  });
  it('hydrates dynamic params without bundling build-only Node imports', async () => {
    await withDev(undefined, async base => {
      const html = await (await fetch(base + '/items/ruby')).text();
      expect(html).toContain('item:ruby');
      expect(html).toContain('"params":{"key":"ruby"}');
      const js = await fetch(base + '/_then/pages/items/[key].js');
      expect(js.status).toBe(200);
      expect(await js.text()).not.toMatch(/node:fs|build-only\.key/);
    });
  });
  it('dispatches rewritten pages, files and APIs without skipping guards or sharing cache entries', async () => {
    await withDev('public, max-age=3600', async base => {
      const file = await fetch(base + '/alias/file', { headers: { 'if-none-match': '*' } });
      expect(file.headers.get('cache-control')).toBe('private, no-store');
      expect(await file.text()).toBe('User-agent: *\n');
      const api = await fetch(base + '/alias/api');
      expect(api.headers.get('cache-control')).toBe('private, no-store');
      expect(await api.json()).toEqual({ ok: true });
      expect((await fetch(base + '/alias/private')).status).toBe(403);
      expect(await (await fetch(base + '/alias/42')).text()).toContain('post:42');
    });
  });

  it('revalidates by default, with an ETag and Last-Modified, and answers a match with a 304', async () => {
    await withDev(undefined, async (base) => {
      const res = await fetch(`${base}/robots.txt`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('User-agent: *\n');
      expect(res.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
      const etag = res.headers.get('etag');
      expect(etag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/);
      expect(res.headers.get('last-modified')).toBeTruthy();

      const again = await fetch(`${base}/robots.txt`, { headers: { 'if-none-match': etag! } });
      expect(again.status).toBe(304);
      expect(await again.text()).toBe('');
      expect(again.headers.get('etag')).toBe(etag);
      expect(again.headers.get('x-content-type-options')).toBe('nosniff');
    });
  });

  it('takes static.publicCacheControl', async () => {
    await withDev('public, max-age=3600', async (base) => {
      const res = await fetch(`${base}/robots.txt`);
      await res.arrayBuffer();
      expect(res.headers.get('cache-control')).toBe('public, max-age=3600');
    });
  });

  it('refuses a symlink that points outside public/', async () => {
    await withDev(undefined, async (base) => {
      const res = await fetch(`${base}/leak.txt`);
      expect(await res.text()).not.toContain('outside public/');
      expect(res.status).toBe(404);
    });
  });
});
