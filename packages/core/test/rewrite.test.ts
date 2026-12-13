import { describe, expect, it, vi } from 'vitest';
import { createMiddlewareRunner, isRewrittenRequest, middlewareDecision, respondWithMiddleware } from '../src/runtime/middleware.js';

const incoming = (path = '/old', init?: RequestInit) => new Request('https://app.test' + path, init);

describe('internal middleware dispatch', () => {
  it('rechecks the destination matcher, cookies, parameters and URL before continuing', async () => {
    const runner = createMiddlewareRunner({
      config: { matcher: ['/old', '/users/:id'] },
      default(ctx) {
        if (ctx.pathname === '/old') {
          ctx.headers.set('x-first', 'old');
          return ctx.rewrite(new URL('/users/42/', ctx.url));
        }
        expect(ctx.params.id).toBe('42');
        expect(ctx.pathname).toBe('/users/42');
        expect(ctx.request.url).toBe(ctx.url.href);
        expect(ctx.query.tab).toEqual(['one', 'two']);
        if (!ctx.cookies.has('session')) return ctx.deny(401);
        ctx.headers.set('x-second', 'new');
      },
    });
    const path = '/old?tab=one&tab=two';
    const denied = await runner.run(incoming(path));
    expect(denied.response?.status).toBe(401);
    expect(denied.response?.headers.get('x-first')).toBe('old');
    const source = incoming(path, { method: 'POST', headers: { cookie: 'session=1' }, body: 'data' });
    const result = await runner.run(source);
    expect(result.matched).toBe(true);
    expect(result.headers?.get('x-first')).toBe('old');
    expect(result.headers?.get('x-second')).toBe('new');
    expect(result.rewrittenRequest?.method).toBe('POST');
    expect(await result.rewrittenRequest?.text()).toBe('data');
    expect(isRewrittenRequest(source)).toBe(false);
    expect(isRewrittenRequest(result.rewrittenRequest!)).toBe(true);
    expect(isRewrittenRequest(incoming('/users/42', { headers: { 'x-vura-rewrite': '1' } }))).toBe(false);
  });

  it.each([
    ['/new', '/new?q=1'], ['/new?', '/new'], ['/new?a=2', '/new?a=2'],
    ['https://app.test/new?q=3', '/new?q=3'], ['/café', '/caf%C3%A9?q=1'],
  ])('resolves %s even when the target is outside the matcher', async (to, expected) => {
    const runner = createMiddlewareRunner({ config: { matcher: '/old' }, default: ctx => ctx.rewrite(to) });
    const result = await runner.run(incoming('/old?q=1'));
    expect(result.matched).toBe(true);
    expect(result.rewrittenRequest?.url).toBe('https://app.test' + expected);
  });

  it.each([
    '//outside.test/x', 'https://outside.test', 'http://app.test/', 'https://app.test:444/',
    'https://user@app.test/', '/\\outside.test/', '/a#fragment', 'relative', 'javascript:alert(1)',
    '/__tasks', '/__tasks/x', '/__health', '/__vura/action', '/__vura/revalidate', '/@fs/tmp', '/_then/pages/a.js',
    '/%5F%5Ftasks', '/%252f__tasks', '/a/../secret', '/a/%2e%2e/secret', '/a//b', '/a%2fb',
    '/%73ecret', '/secret/index.html', '/secret%5cadmin', '/x%00', '/%ff', '/x\n',
  ])('refuses ambiguous or restricted target %s', async to => {
    const runner = createMiddlewareRunner({ default: ctx => ctx.rewrite(to) });
    const result = await runner.run(incoming());
    expect(result.response?.status).toBe(400);
    expect(result.rewrittenRequest).toBeUndefined();
    expect(result.response?.headers.get('cache-control')).toBe('private, no-store');
  });

  it('cannot change host routing by mutating the URL or using it to forge a new origin', async () => {
    const url = new URL(incoming().url);
    const runner = createMiddlewareRunner({ default(ctx) {
      ctx.url.href = 'https://outside.test/__tasks';
      return ctx.rewrite(new URL('/other', ctx.url));
    } });
    expect((await runner.run(incoming(), url)).response?.status).toBe(400);
    expect(url.href).toBe(incoming().url);
  });

  it('detects cycles and bounds changing-query chains', async () => {
    let calls = 0;
    for (const next of [(path: string) => path === '/old' ? '/new' : '/old', () => '/old', () => '/old?' + calls]) {
      calls = 0;
      const runner = createMiddlewareRunner({ default(ctx) {
        calls++;
        return ctx.rewrite(next(ctx.pathname));
      } });
      expect((await runner.run(incoming())).response?.status).toBe(508);
      expect(calls).toBeLessThanOrEqual(9);
    }
  });

  it('requires explicit host support, including for the static edge decision protocol', async () => {
    const runner = createMiddlewareRunner({ config: { matcher: '/old' }, default: ctx => ctx.rewrite('/new') });
    const render = vi.fn((req: Request) => new Response(req.url, { headers: { 'cache-control': 'public' } }));
    const decision = await middlewareDecision(runner, incoming());
    expect(decision.headers.get('x-vura-middleware')).toBe('respond');
    expect(decision.status).toBe(501);
    expect((await respondWithMiddleware(runner, incoming(), render)).status).toBe(501);
    expect((await respondWithMiddleware(runner, incoming(), render, () => false)).status).toBe(501);
    expect(render).not.toHaveBeenCalled();
    const response = await respondWithMiddleware(runner, incoming(), render, path => path === '/new');
    expect(await response.text()).toBe('https://app.test/new');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });
});
