/**
 * public/ caching in a built app, from the packed tarballs: an unhashed file
 * revalidates (so an edit is seen after a redeploy) and the revalidation is a
 * 304; `static.publicCacheControl` changes the policy; content-hashed client
 * bundles stay immutable either way.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { scaffoldAndBuild, buildVariant, bootServer } from './helpers.js';

let server: Awaited<ReturnType<typeof bootServer>>;
let configured: Awaited<ReturnType<typeof bootServer>>;

beforeAll(async () => {
  const app = await scaffoldAndBuild();
  server = await bootServer({ NODE_ENV: 'production', PORT: '0' });
  const variant = await buildVariant(app, "{ static: { publicCacheControl: 'public, max-age=600' } }");
  configured = await bootServer({ NODE_ENV: 'production', PORT: '0' }, variant.dir);
}, 300_000);

afterAll(async () => {
  await server?.kill();
  await configured?.kill();
});

async function bundlePath(base: string): Promise<string> {
  const html = await (await fetch(`${base}/mixed`)).text();
  const src = /<script type="module" src="(\/_then\/[^"]+\.js)"/.exec(html)?.[1];
  expect(src).toBeTruthy();
  return src!;
}

describe('C1: public/ files revalidate by default', () => {
  it('sends must-revalidate with an ETag and Last-Modified', async () => {
    const res = await fetch(`${server.url}/robots.txt`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    expect(res.headers.get('etag')).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/);
    expect(res.headers.get('last-modified')).toBeTruthy();
    expect(await res.text()).toContain('User-agent');
  });

  it('answers the revalidation with a bodyless 304', async () => {
    const first = await fetch(`${server.url}/robots.txt`);
    await first.arrayBuffer();
    const again = await fetch(`${server.url}/robots.txt`, { headers: { 'if-none-match': first.headers.get('etag')! } });
    expect(again.status).toBe(304);
    expect((await again.arrayBuffer()).byteLength).toBe(0);
    const since = await fetch(`${server.url}/robots.txt`, { headers: { 'if-modified-since': first.headers.get('last-modified')! } });
    expect(since.status).toBe(304);
  });

  it('keeps content-hashed client bundles immutable, and revalidates prerendered pages', async () => {
    const bundle = await fetch(`${server.url}${await bundlePath(server.url)}`);
    await bundle.arrayBuffer();
    expect(bundle.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const page = await fetch(`${server.url}/`);
    await page.arrayBuffer();
    expect(page.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    expect(page.headers.get('etag')).toBeTruthy();
  });
});

describe('C2: static.publicCacheControl sets the public/ policy', () => {
  it('reaches public/ files only', async () => {
    const robots = await fetch(`${configured.url}/robots.txt`);
    await robots.arrayBuffer();
    expect(robots.headers.get('cache-control')).toBe('public, max-age=600');
    const bundle = await fetch(`${configured.url}${await bundlePath(configured.url)}`);
    await bundle.arrayBuffer();
    expect(bundle.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const page = await fetch(`${configured.url}/`);
    await page.arrayBuffer();
    expect(page.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
  });
});
