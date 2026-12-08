import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { build, buildManifest } from '@celsian/vura-core';
import { lambdaAdapter } from '../src/index.js';

describe('adapter-lambda raw Response headers and Set-Cookie parity', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('preserves reply.headers and Set-Cookie on raw Response returns', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vura-lambda-raw-resp-'));
    dirs.push(root);

    await mkdir(join(root, 'src/api'), { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'lambda-parity', type: 'module' }));
    await writeFile(
      join(root, 'src/api/_hooks.ts'),
      `import { cookieSession } from '@celsian/vura-core';
export const onRequest = [
  cookieSession({ secret: 'test-session-secret-000000000000' }),
  (_req, reply) => { reply.header('x-lambda-hook', '1'); },
];
`,
    );
    await writeFile(
      join(root, 'src/api/login.ts'),
      `export function POST(req, reply) {
  req.session.user = 'carol';
  reply.header('x-lambda-route', '2');
  return new Response('<p>ok</p>', {
    status: 201,
    headers: { 'content-type': 'text/html', 'set-cookie': 'theme=light; Path=/' },
  });
}
`,
    );

    const manifest = await buildManifest(root);
    const outDir = join(root, 'dist');
    await build(manifest, { adapter: lambdaAdapter() }, root, outDir);

    const mod = (await import(pathToFileURL(join(outDir, 'lambda', 'api_login_post', 'index.js')).href)) as {
      handler: (event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<{
        statusCode: number;
        headers?: Record<string, string>;
        cookies?: string[];
        body?: string;
      }>;
    };

    const result = await mod.handler(
      {
        version: '2.0',
        routeKey: 'POST /api/login',
        rawPath: '/api/login',
        rawQueryString: '',
        headers: { host: 'example.com' },
        isBase64Encoded: false,
        requestContext: {
          domainName: 'example.com',
          http: { method: 'POST', path: '/api/login', protocol: 'HTTP/1.1', sourceIp: '127.0.0.1', userAgent: 'test' },
        },
      },
      {},
    );

    expect(result.statusCode).toBe(201);
    expect(result.body).toBe('<p>ok</p>');
    expect(result.headers?.['content-type']).toBe('text/html');
    expect(result.headers?.['x-lambda-hook']).toBe('1');
    expect(result.headers?.['x-lambda-route']).toBe('2');
    expect(result.cookies?.some((c) => c.startsWith('theme=light'))).toBe(true);
    expect(result.cookies?.some((c) => c.startsWith('vura_session='))).toBe(true);
  });
});
