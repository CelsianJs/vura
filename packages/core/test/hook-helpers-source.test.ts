/**
 * The generated `dist/functions/` entry runs its hooks through
 * HOOK_HELPERS_SOURCE, the one source the Lambda and Cloudflare handlers also
 * interpolate. Each adapter carries the matching test, so a template that grows
 * its own copy of a helper again fails here instead of drifting quietly.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Buffer } from 'node:buffer';
import { generateFunctionEntry } from '../src/build.js';
import { HOOK_HELPERS_SOURCE } from '../src/hooks.js';
import type { ApiRoute } from '../src/manifest.js';

const HELPERS = ['normalizeHooks', 'mergeHooks', 'runHooks', 'runOnError', 'runOnResponse'];
const route: ApiRoute = { filePath: 'src/api/item.ts', urlPattern: '/api/item', methods: ['GET'], kind: 'serverless', config: {} };

function dataUrl(source: string): string {
  return `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
}

afterEach(() => { vi.restoreAllMocks(); });

describe('hook helpers in the generated function entry', () => {
  it('come from HOOK_HELPERS_SOURCE, with no copy of their own', () => {
    const entry = generateFunctionEntry(route, '/project', 'src/api/_hooks.ts');
    expect(entry.split(HOOK_HELPERS_SOURCE)).toHaveLength(2);
    const rest = entry.replace(HOOK_HELPERS_SOURCE, '');
    for (const name of HELPERS) expect(rest, name).not.toMatch(new RegExp(`function ${name}\\(`));
  });

  it('run global onError hooks before the route\'s, and a throwing hook hands its error on', async () => {
    const hooksSource = `
export const onError = [
  (err) => { globalThis.__onErrorOrder.push('global-1:' + err.message); throw new Error('replaced'); },
  (err) => { globalThis.__onErrorOrder.push('global-2:' + err.message); },
];
`;
    const routeSource = `
export function onError(err, _req, reply) {
  globalThis.__onErrorOrder.push('route:' + err.message);
  reply.status(503).json({ error: err.message });
}
export function GET() { throw new Error('boom'); }
`;
    const source = generateFunctionEntry(route, '/tmp', 'src/api/_hooks.ts')
      .replace(/from '\.\/route\.js';/, `from '${dataUrl(routeSource)}';`)
      .replace(/from '\.\/hooks\.js';/, `from '${dataUrl(hooksSource)}';`);
    const fn = (await import(/* @vite-ignore */ dataUrl(source))).default;
    (globalThis as Record<string, unknown>).__onErrorOrder = [];

    const res = await fn.fetch(new Request('http://x/api/item'));

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'replaced' });
    expect((globalThis as Record<string, unknown>).__onErrorOrder).toEqual(['global-1:boom', 'global-2:replaced', 'route:replaced']);
  });
});
