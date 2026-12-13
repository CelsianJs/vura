import { describe, expect, it, vi } from 'vitest';
import { h } from 'what-framework';
import { createPagesHandler, buildWhatRoutes } from '../src/runtime/pages.js';
import { createMiddlewareRunner, respondWithMiddleware } from '../src/runtime/middleware.js';
import { createManagedCache, revalidatePath, revalidateTag } from '../src/runtime/managed-cache.js';

// A dispatch namespace supplies storage scope, not the calling page. A new
// engine per fetch makes a process-local cache unable to satisfy these tests.
function fixture() {
  const entries = new Map<string, string>();
  const generations = new Map<string, string>();
  const broker = vi.fn(async (input: string, init: RequestInit = {}) => {
    const req = new Request(input, init);
    const [, area, segment] = new URL(req.url).pathname.split('/');
    if (area === 'tags' && req.method === 'POST') {
      const {keys} = await req.json() as {keys: string[]};
      return Response.json({values: Object.fromEntries(keys.map(k => [k, generations.get(k) ?? null]))});
    }
    const key = Buffer.from(segment!, 'base64url').toString();
    if (req.method === 'PUT') {
      (area === 'tags' ? generations : entries).set(key, await req.text());
      return new Response(null, {status: 204});
    }
    return entries.has(key) ? new Response(entries.get(key)) : new Response(null, {status: 404});
  });
  let time = 1000;
  const render = vi.fn(async () => ({html: 'render-' + time, status: 200}));
  function page(path: string, headers?: HeadersInit, tags = ['products']) {
    const request = new Request('https://shop.test' + path, { headers });
    return createManagedCache(broker, () => time).handle({
      request, path: new URL(request.url).pathname, config: {revalidate: 10, tags, mode:'static'},
    }, render);
  }
  return {page, render, broker, entries, advance(ms: number) { time += ms; }};
}

describe('managed native page cache', () => {
  it.each([false, 0, ''])('never treats invalid vary %j as public', async value => {
    const f = fixture();
    const cache = createManagedCache(f.broker);
    const result = await cache.handle({ request: new Request('https://shop.test/a'), path:'/a',
      config: { revalidate: 10, vary: value as string } }, f.render);
    expect(result.headers?.['x-what-cache']).toBe('BYPASS');
    expect(f.broker).not.toHaveBeenCalled();
  });

  it.each([['cache-control','private, no-store'], ['vary','accept-language'], ['set-cookie','a=1']])(
    'bypasses reads and writes when middleware adds %s', async (name, value) => {
      const f = fixture();
      let serial = 0;
      const handle = createPagesHandler({ cache: createManagedCache(f.broker), routes: buildWhatRoutes([{
        urlPattern:'/a', mode:'server', filePath:'src/pages/a.tsx', hasGetServerData:false,
        config:{revalidate:10}, module:{default:()=>h('p',null,String(++serial))},
      }]) });
      const fresh = () => new Request('https://shop.test/a');
      const middleware = createMiddlewareRunner({ default(ctx) { ctx.headers.set(name, value); } });
      const visit = async () => (await respondWithMiddleware(middleware, fresh(), handle)).text();
      await visit();
      expect(f.broker).not.toHaveBeenCalled();
      const shared = await (await handle(fresh())).text();
      expect(await visit()).not.toBe(shared);
      expect(await (await handle(fresh())).text()).toBe(shared);
    });

  it('retains Unicode invalidation keys without emitting invalid HTTP headers', async () => {
    const f = fixture();
    let serial = 0;
    const handle = createPagesHandler({ cache: createManagedCache(f.broker), routes: buildWhatRoutes([{
      urlPattern:'/a', mode:'server', filePath:'src/pages/a.tsx', hasGetServerData:false,
      config:{revalidate:10, tags:['商品', 'safe']}, module:{default:()=>h('p',null,String(++serial))},
    }]) });
    const visit = () => handle(new Request('https://shop.test/a'));
    const page = await visit();
    expect(page.headers.get('x-vura-cache-tag')).toBe('safe');
    const first = await page.text();
    expect(await (await visit()).text()).toBe(first);
    await revalidateTag('商品', {fetch:f.broker});
    expect(await (await visit()).text()).not.toBe(first);
  });

  it('reuses HTML across instances, refreshes on expiry, and isolates path and tag invalidation', async () => {
    const f = fixture();
    await f.page('/a');
    await f.page('/b');
    f.advance(9999);
    expect((await f.page('/a')).html).toBe('render-1000');
    expect(f.render).toHaveBeenCalledTimes(2);
    await revalidatePath('/a', {fetch: f.broker});
    expect((await f.page('/a')).html).toBe('render-10999');
    expect((await f.page('/b')).html).toBe('render-1000');
    f.advance(1);
    expect((await f.page('/b')).html).toBe('render-11000');
    await revalidateTag('products', {fetch: f.broker});
    f.advance(1);
    expect((await f.page('/a')).html).toBe('render-11001');
    expect((await f.page('/b')).html).toBe('render-11001');
  });

  it('invalidates both canonical and slash forms, without merging their actual HTML', async () => {
    const f = fixture();
    await f.page('/products/');
    f.advance(1);
    expect((await f.page('/products')).html).toBe('render-1001');
    await revalidatePath('/products', { fetch: f.broker });
    f.advance(1);
    expect((await f.page('/products/')).html).toBe('render-1002');
    expect((await f.page('/products')).html).toBe('render-1002');
  });

  it('keeps private requests and responses out of shared storage', async () => {
    const f = fixture();
    await f.page('/p');
    f.advance(20);
    for (const headers of [{cookie: 'session=user'}, {authorization:'Bearer example'}, {cookie:'__Host-vura-draft=test'}]) {
      expect((await f.page('/p', headers)).html).toBe('render-1020');
    }
    await f.page('/p?draft=1');
    expect(f.render).toHaveBeenCalledTimes(5);
    expect((await f.page('/p')).html).toBe('render-1000');
    for (const h of ['cache-control','set-cookie','vary']) {
      f.render.mockResolvedValueOnce({html:'private',status:200, ...{headers:{[h]:'private'}}});
      await f.page('/'+h);
    }
    expect(f.entries.size).toBe(1);
  });

  it('cannot republish stale content if a mutation commits during rendering', async () => {
    const f = fixture();
    f.render.mockImplementationOnce(async () => {
      await revalidateTag('products', {fetch: f.broker});
      return {html: 'old', status: 200};
    });
    await f.page('/race');
    expect((await f.page('/race')).html).toBe('render-1000');
  });

  it('fails open for rendering but rejects an unacknowledged mutation', async () => {
    const f = fixture();
    f.broker.mockResolvedValue(new Response(null, {status:403}));
    expect((await f.page('/a')).html).toBe('render-1000');
    await expect(revalidateTag('products', {fetch: f.broker})).rejects.toThrow(/invalidation/i);
    expect(f.entries.size).toBe(0);
  });
});
