import { describe, expect, it } from 'vitest';
import { createApiApp } from '../src/runtime/api-app.js';

const echo = {
  urlPattern: '/api/echo', methods: ['POST'] as const, kind: 'serverless' as const,
  filePath: 'src/api/echo.ts', config: {},
  module: { POST: async (req: any) => ({ length: JSON.stringify(req.body).length }) },
};

function post(app: ReturnType<typeof createApiApp>, bytes: number): Promise<Response> {
  // A JSON string of `bytes` bytes in total, quotes included.
  const body = JSON.stringify('x'.repeat(bytes - 2));
  return app.handle(new Request('http://localhost/api/echo', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(body.length) },
    body,
  }));
}

describe('createApiApp bodyLimit', () => {
  it('answers a body over the limit with Celsian\'s 413 and accepts one at the limit', async () => {
    const app = createApiApp({ routes: [echo as any], bodyLimit: 64 });
    const over = await post(app, 65);
    expect(over.status).toBe(413);
    expect(await over.text()).toContain('exceeds the 64 byte limit');
    const at = await post(app, 64);
    expect(at.status).toBe(200);
    expect(await at.json()).toEqual({ length: 64 });
  });

  it('keeps Celsian\'s 1 MiB default when unset', async () => {
    const app = createApiApp({ routes: [echo as any] });
    expect((await post(app, 1024 * 1024)).status).toBe(200);
    expect((await post(app, 1024 * 1024 + 1)).status).toBe(413);
  });

  it('turns the limit off with 0', async () => {
    const app = createApiApp({ routes: [echo as any], bodyLimit: 0 });
    expect((await post(app, 2 * 1024 * 1024)).status).toBe(200);
  });

  it.each([-1, 1.5, Number.NaN, '1mb'])('rejects %s', (bodyLimit) => {
    expect(() => createApiApp({ routes: [echo as any], bodyLimit: bodyLimit as number })).toThrow(
      /createApiApp bodyLimit must be a whole number of bytes, 0 or more/,
    );
  });
});
