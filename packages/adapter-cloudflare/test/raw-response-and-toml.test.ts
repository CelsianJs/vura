import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { build, buildManifest } from '@celsian/vura-core';
import { cloudflareAdapter, generateWranglerToml } from '../src/index.js';

describe('adapter-cloudflare raw Response headers and TOML escaping', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('escapes quotes and backslashes in generated wrangler.toml strings', () => {
    const toml = generateWranglerToml(
      {
        name: 'app-"quoted"',
        compatibilityDate: '2026-01-01',
        routes: [{ pattern: 'example.com/a"b/*', zone_name: 'zone\\1' }],
        kv: [{ binding: 'KV', id: 'id"1', preview_id: 'prev"2' }],
        d1: [{ binding: 'DB', database_name: 'db"1', database_id: 'did"1' }],
        r2: [{ binding: 'BUCKET', bucket_name: 'bucket"1' }],
      },
      [],
      [],
      './assets',
    );

    expect(toml).toContain('name = "app-\\"quoted\\""');
    expect(toml).toContain('pattern = "example.com/a\\"b/*"');
    expect(toml).toContain('zone_name = "zone\\\\1"');
    expect(toml).toContain('id = "id\\"1"');
    expect(toml).toContain('bucket_name = "bucket\\"1"');
  });

  it('preserves reply.headers and Set-Cookie on raw Response returns in Cloudflare Worker entry', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vura-cf-raw-resp-'));
    dirs.push(root);

    await mkdir(join(root, 'src/api'), { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'cf-parity', type: 'module' }));
    await writeFile(
      join(root, 'src/api/_hooks.ts'),
      `import { cookieSession } from '@celsian/vura-core';
export const onRequest = [
  cookieSession({ secret: 'test-session-secret-000000000000' }),
  (_req, reply) => { reply.header('x-cf-hook', '1'); },
];
`,
    );
    await writeFile(
      join(root, 'src/api/login.ts'),
      `export function POST(req, reply) {
  req.session.user = 'bob';
  reply.header('x-cf-route', '2');
  return new Response('<p>logged in</p>', {
    status: 201,
    headers: { 'content-type': 'text/html', 'set-cookie': 'theme=dark; Path=/' },
  });
}
`,
    );

    const manifest = await buildManifest(root);
    const outDir = join(root, 'dist');
    await build(manifest, { adapter: cloudflareAdapter({ name: 'cf-parity' }) }, root, outDir);

    const worker = (await import(pathToFileURL(join(outDir, 'cloudflare', 'entry.js')).href)) as {
      default: { fetch(req: Request, env: Record<string, unknown>, ctx: Record<string, unknown>): Promise<Response> };
    };
    const res = await worker.default.fetch(new Request('https://example.com/api/login', { method: 'POST' }), {}, {});

    expect(res.status).toBe(201);
    expect(await res.text()).toBe('<p>logged in</p>');
    expect(res.headers.get('content-type')).toBe('text/html');
    expect(res.headers.get('x-cf-hook')).toBe('1');
    expect(res.headers.get('x-cf-route')).toBe('2');
    const cookies = res.headers.getSetCookie();
    expect(cookies.some((c) => c.startsWith('theme=dark'))).toBe(true);
    expect(cookies.some((c) => c.startsWith('vura_session='))).toBe(true);
  });
});
