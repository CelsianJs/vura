import { describe, expect, it, vi } from 'vitest';
import { h } from 'what-framework';
import { badRequest, forbidden } from '../src/errors.js';
import { actionFormToken, defineFormAction } from '../src/runtime/action-form.js';
import { actionRegistry, registerActionModules } from '../src/runtime/actions.js';
import { createApiApp, type ApiAppOptions } from '../src/runtime/api-app.js';
import { createVuraCache } from '../src/runtime/cache.js';
import { useLoaderData } from '../src/runtime/loader.js';
import { buildWhatRoutes, createPagesHandler } from '../src/runtime/pages.js';

const origin = 'https://app.example';
const url = origin + '/__vura/action';
const token = 'a'.repeat(64);
const cookie = '__Host-vura-form-csrf=' + token;
const fields = { _action: 'todos#save', _csrf: token, text: 'coffee' };
const redirectTo = '/todos?added=1#last';

function fixture(options: Partial<ApiAppOptions> = {}) {
  const handler = vi.fn();
  const save = defineFormAction({ redirectTo }, handler);
  const app = createApiApp({
    routes: [], enableActions: true,
    formActions: { todos: { save, default: save, ordinary: vi.fn() } },
    ...options,
  });
  const post = (body: BodyInit = new URLSearchParams(fields), headers: Record<string, string> = {}) =>
    app.handle(new Request(url, { method: 'POST', headers: { origin, cookie, ...headers }, body }));
  return { post, handler, save };
}

describe('native action forms', () => {
  it.each([false, true])('issues a per-request token in private server HTML (streaming: %s)', async streaming => {
    const routes = buildWhatRoutes([{
      urlPattern: '/todos', mode: 'server', config: { streaming, revalidate: 60 },
      filePath: 'src/pages/todos.tsx', hasGetServerData: false,
      module: {
        loader: ({ request }) => ({ csrf: actionFormToken(request) }),
        default: () => h('input', { type: 'hidden', name: '_csrf', value: useLoaderData<{ csrf: string }>().csrf }),
      },
      layoutModules: [{
        loader: ({ request }) => actionFormToken(request),
        default: props => h('div', null, props.children),
      }],
    }]);
    const handle = createPagesHandler({ routes, cache: createVuraCache({}).engine });
    const visit = (headers: Record<string, string> = {}) => handle(new Request(origin + '/todos', { headers }));
    const first = await visit();
    expect(first.headers.get('cache-control')).toBe('private, no-store');
    const setCookie = first.headers.get('set-cookie')!;
    expect(setCookie).toMatch(/^__Host-vura-form-csrf=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Lax; Secure$/);
    const issued = setCookie.split(';')[0]!.split('=')[1]!;
    const html = await first.text();
    expect(html).toContain(`value="${issued}"`);
    expect(html).toContain(`"layout:0":"${issued}"`);
    const second = await visit();
    expect(await second.text()).not.toContain(issued);
    expect(second.headers.get('set-cookie')).not.toBe(setCookie);
    const returning = await visit({ cookie });
    expect(await returning.text()).toContain(`value="${token}"`);
    expect(returning.headers.get('set-cookie')).toBeNull();
    expect(returning.headers.get('cache-control')).toBe('private, no-store');
    expect(() => actionFormToken(undefined)).toThrow(/server page request/);
  });

  it('passes repeated fields and server request headers, strips controls and ignores client redirects', async () => {
    const { post, handler } = fixture();
    const body = new URLSearchParams({ ...fields, _redirect: '//evil.example', args: '[]' });
    body.append('text', 'tea');
    const res = await post(body, { cookie: cookie + '; session=verified', referer: 'https://evil.example' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(redirectTo);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).toBe('');
    expect(handler).toHaveBeenCalledTimes(1);
    const [form, request] = handler.mock.calls[0]!;
    expect(form.getAll('text')).toEqual(['coffee', 'tea']);
    expect(form.has('_csrf') || form.has('_action')).toBe(false);
    expect(request.headers.get('cookie')).toContain('session=verified');
    expect(request.method).toBe('POST');
  });

  it('preserves multipart files and rejects unreadable multipart bodies', async () => {
    const { post, handler } = fixture();
    const body = new FormData();
    for (const [name, value] of Object.entries(fields)) body.append(name, value);
    body.append('photo', new Blob(['abc']), 'abc.txt');
    expect((await post(body)).status).toBe(303);
    expect(await handler.mock.calls[0]![0].get('photo').text()).toBe('abc');
    expect((await post('broken', { 'content-type': 'multipart/form-data' })).status).toBe(400);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('does not cross the JSON/form boundary or dispatch a stale or default export', async () => {
    const { post, handler, save } = fixture();
    registerActionModules({ todos: { save } });
    expect(actionRegistry.get('todos#save')).toBeUndefined();
    const mixed = { 'x-vura-action': 'todos#save', 'x-vura-csrf': token };
    expect((await post(undefined, mixed)).status).toBe(415);
    expect((await post('{"args":[]}', {
      ...mixed, 'content-type': 'application/json', cookie: '__Host-vura-csrf=' + token,
    })).status).toBe(404);
    for (const id of ['todos#ordinary', 'todos#default', '<unknown>']) {
      const res = await post(new URLSearchParams({ ...fields, _action: id }));
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain(id);
    }
    const other = fixture({ formActions: { alternate: { save } } });
    expect((await other.post()).status).toBe(404);
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    { origin: '' }, { origin: 'null' }, { origin: 'http://app.example' },
    { origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' },
    { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' },
    { cookie: '' }, { cookie: 'vura-form-csrf=' + token }, { cookie: '__Host-vura-csrf=' + token },
    { cookie: '__Host-vura-form-csrf=' + 'b'.repeat(64) },
  ])('rejects invalid request credentials %j', async headers => {
    const { post, handler } = fixture();
    expect((await post(undefined, headers)).status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([['_csrf', 403], ['_action', 400]] as const)('requires exactly one %s', async (key, status) => {
    const { post, handler } = fixture();
    const body = new URLSearchParams(fields);
    body.append(key, fields[key]);
    expect((await post(body)).status).toBe(status);
    body.delete(key);
    expect((await post(body)).status).toBe(status);
    expect(handler).not.toHaveBeenCalled();
  });

  it('keeps the global auth hook in front of the mutation', async () => {
    const { post, handler } = fixture({ globalHooks: {
      onRequest: [(_req, reply) => reply.status(401).send('Sign in')],
    } });
    expect((await post()).status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([64, 0, 2 * 1024 * 1024])('applies the smaller of api.bodyLimit=%i and 1 MiB to raw bytes', async bodyLimit => {
    const { post, handler } = fixture({ bodyLimit });
    const body = new URLSearchParams({ ...fields, text: bodyLimit === 64 ? 'small' : 'é'.repeat(180_000) });
    const response = await post(body);
    expect(response.status).toBe(413);
    expect(handler).not.toHaveBeenCalled();
  });

  it('caps declared and streamed bytes before multipart parsing, even without an API limit', async () => {
    const { post, handler } = fixture({ bodyLimit: 0 });
    const headers = { 'content-type': 'multipart/form-data; boundary=missing' };
    expect((await post('malformed', { ...headers, 'content-length': '1048577' })).status).toBe(413);
    expect((await post(new Uint8Array(1048577), headers)).status).toBe(413);
    expect(handler).not.toHaveBeenCalled();
  });

  it('preserves public 4xx errors as plain text and does not redirect or expose unexpected errors', async () => {
    const { post, handler } = fixture();
    handler.mockRejectedValueOnce(badRequest('<b>Required</b>')).mockRejectedValueOnce(forbidden('Denied'))
      .mockRejectedValueOnce(new Error('private database details'));
    const invalid = await post();
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get('content-type')).toContain('text/plain');
    expect(await invalid.text()).toBe('<b>Required</b>');
    expect((await post()).status).toBe(403);
    const failed = await post();
    expect(failed.status).toBe(500);
    expect(failed.headers.has('location')).toBe(false);
    expect(await failed.text()).toBe('Internal Server Error');
  });

  it.each(['', 'https://other.example', 'javascript:alert(1)', '//host', '/\\host', '/%5chost',
    '/x/..//host', '/%2e%2e//host', '/%2fhost', '/\r\nLocation: other'])('refuses unsafe redirect %j', path => {
    expect(() => defineFormAction({ redirectTo: path }, vi.fn())).toThrow(/local path/);
  });
});
