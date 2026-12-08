import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { build, generateServerEntry } from '../src/build.js';
import { buildManifest, type RouteManifest } from '../src/manifest.js';
import { formatDevErrorHtml } from '../src/document.js';

describe('generateServerEntry safe JS string codegen', () => {
  it('JSON-escapes quotes and special characters in paths and patterns', () => {
    const manifest: RouteManifest = {
      api: [
        {
          filePath: "src/api/o'brien.ts",
          urlPattern: "/api/o'brien",
          methods: ['GET'],
          kind: 'serverless',
          config: {},
        },
      ],
      pages: [
        {
          filePath: "src/pages/it's.tsx",
          urlPattern: "/it's",
          mode: 'server',
          hasLoader: false,
          hasGetServerData: false,
          config: {},
          layouts: ["src/pages/a'b/_layout.tsx"],
        },
      ],
      layouts: [{ filePath: "src/pages/a'b/_layout.tsx", dirPattern: "src/pages/a'b" }],
      actions: [
        {
          filePath: "src/actions/user's.ts",
          moduleId: "user's",
          exports: ['save'],
        },
      ],
      timestamp: new Date().toISOString(),
    };

    const source = generateServerEntry(manifest, '/tmp/app', "src/api/hooks'1.ts");
    expect(source).toContain(`from "./api/o'brien.js"`);
    expect(source).toContain(`urlPattern: "/api/o'brien"`);
    expect(source).toContain(`from "./pages/it's.js"`);
    expect(source).toContain(`from "./actions/user's.js"`);
    expect(source).toContain(`from "./api/hooks'1.js"`);
    // Must not contain unescaped single-quoted route literals
    expect(source).not.toContain("'./api/o'brien.js'");
  });
});

describe('formatDevErrorHtml', () => {
  it('includes escaped message, location, and stack trace', () => {
    const err = new Error('Boom <script>alert(1)</script>');
    err.stack = 'Error: Boom <script>alert(1)</script>\n    at Page (src/pages/index.tsx:12:5)';
    const html = formatDevErrorHtml(err);
    expect(html).toContain('500 Server Error');
    expect(html).toContain('Error: Boom &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('src/pages/index.tsx:12:5');
    expect(html).toContain('vura-err-stack');
    expect(html).not.toContain('<script>alert(1)');
  });
});

describe('dist/functions raw Response header and Set-Cookie parity', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('merges reply.headers and Set-Cookie onto raw Response returns without clobbering content-type', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vura-fn-raw-resp-'));
    dirs.push(root);

    await mkdir(join(root, 'src/api'), { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'fn-parity', type: 'module' }));
    await writeFile(
      join(root, 'src/api/_hooks.ts'),
      `import { cookieSession } from '@celsian/vura-core';
export const onRequest = [
  cookieSession({ secret: '0123456789abcdef0123456789abcdef' }),
  (_req, reply) => { reply.header('x-hook', 'yes'); },
];
`,
    );
    await writeFile(
      join(root, 'src/api/raw.ts'),
      `export function POST(req, reply) {
  req.session.user = 'alice';
  reply.header('x-route', 'ok');
  return new Response('<h1>hello</h1>', {
    status: 201,
    headers: { 'content-type': 'text/html', 'set-cookie': 'extra=1; Path=/' },
  });
}
`,
    );

    const manifest = await buildManifest(root);
    const outDir = join(root, 'dist');
    const result = await build(manifest, {}, root, outDir);
    const fnEntry = result.functions.find((f) => f.route.urlPattern === '/api/raw');
    expect(fnEntry).toBeDefined();

    const mod = (await import(pathToFileURL(fnEntry!.entryPath).href)) as {
      default: { fetch(req: Request): Promise<Response> };
    };
    const res = await mod.default.fetch(new Request('http://localhost/api/raw', { method: 'POST' }));

    expect(res.status).toBe(201);
    expect(await res.text()).toBe('<h1>hello</h1>');
    expect(res.headers.get('content-type')).toBe('text/html');
    expect(res.headers.get('x-hook')).toBe('yes');
    expect(res.headers.get('x-route')).toBe('ok');
    const cookies = res.headers.getSetCookie();
    expect(cookies.some((c) => c.startsWith('extra=1'))).toBe(true);
    expect(cookies.some((c) => c.startsWith('vura_session='))).toBe(true);
  });
});
