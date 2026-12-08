/**
 * An onResponse hook that throws is reported, not dropped, and the hooks after
 * it still run: in the generated `dist/functions/` entry, as HookRunner does
 * on the Node server.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Buffer } from 'node:buffer';
import { generateFunctionEntry } from '../src/build.js';
import type { ApiRoute } from '../src/manifest.js';

const route: ApiRoute = { filePath: 'src/api/item.ts', urlPattern: '/api/item', methods: ['GET'], kind: 'serverless', config: {} };

afterEach(() => { vi.restoreAllMocks(); });

describe('the generated serverless function entry', () => {
  it('reports a throwing onResponse hook and runs the next one', async () => {
    const routeSource = `
export const onResponse = [
  function failingAudit() { throw new Error('audit sink down'); },
  (_req, _reply, info) => { globalThis.__afterFailing = info.statusCode; },
];
export function GET(_req, reply) { return reply.json({ ok: true }); }
`;
    const routeUrl = `data:text/javascript;base64,${Buffer.from(routeSource).toString('base64')}`;
    const source = generateFunctionEntry(route, '/tmp', null).replace(/from '\.\/route\.js';/, `from '${routeUrl}';`);
    const fn = (await import(/* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)).default;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await fn.fetch(new Request('http://x/api/item'));

    expect(res.status).toBe(200);
    expect(error).toHaveBeenCalledWith('[vura] onResponse hook error', { error: 'audit sink down', hook: 'failingAudit' });
    expect((globalThis as Record<string, unknown>).__afterFailing).toBe(200);
  });
});
