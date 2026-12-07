import { gzipSync } from 'node:zlib';
/**
 * The Lambda adapter serves pages.
 *
 * Before this suite existed the SAM template contained one function per API
 * route and nothing else, so `/` and every other page path was an unmapped
 * route: API Gateway answered 403 "Missing Authentication Token" while the
 * build exited 0 and printed the page table. The tests invoke the emitted
 * handler with real API Gateway v2 events, because the defect was never in the
 * generator's shape — it was in what the artifact actually served.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { lambdaAdapter } from '../src/index.js';
import type { AdapterBuildContext, PageRoute, RouteManifest } from '@celsian/vura-core';

const SERVER_PAGE = `import { useLoaderData } from '@celsian/vura-core';

export const page = { mode: 'server', title: 'Posts' };

export async function loader() {
  return { message: 'from-the-loader', at: Date.now() };
}

export default function PostsPage() {
  const data = useLoaderData();
  return <div class="posts"><h1>Posts</h1><p>LOADED:{data.message}</p></div>;
}
`;

function page(overrides: Partial<PageRoute> = {}): PageRoute {
  return {
    filePath: 'src/pages/posts.tsx',
    urlPattern: '/posts',
    mode: 'server',
    hasLoader: true,
    hasGetServerData: false,
    config: { mode: 'server' },
    ...overrides,
  };
}

function scaffold(pageSource = SERVER_PAGE): { root: string; ctx: AdapterBuildContext } {
  const root = mkdtempSync(join(tmpdir(), 'vura-lambda-pages-'));
  mkdirSync(join(root, 'src', 'pages'), { recursive: true });
  writeFileSync(join(root, 'src', 'pages', 'posts.tsx'), pageSource);
  writeFileSync(join(root, 'src', 'pages', 'index.tsx'), "export const page = { mode: 'static' };\nexport default function Home() { return null; }\n");

  mkdirSync(join(root, 'dist', 'static', '_then', 'pages', '_chunks'), { recursive: true });
  writeFileSync(join(root, 'dist', 'static', 'index.html'), '<!DOCTYPE html><h1>PRERENDERED HOME</h1>');
  writeFileSync(join(root, 'dist', 'static', '_then', 'pages', 'dashboard.abc.js'), '/* client bundle */');
  // A split build's shared chunk, one directory further down.
  writeFileSync(join(root, 'dist', 'static', '_then', 'pages', '_chunks', 'chunk.ABCD2345.js'), '/* shared chunk */');

  const outDir = join(root, 'dist');
  const manifest: RouteManifest = {
    api: [],
    pages: [page(), page({ filePath: 'src/pages/index.tsx', urlPattern: '/', mode: 'static', hasLoader: false, config: { mode: 'static' } })],
    layouts: [],
    timestamp: new Date().toISOString(),
  };
  return {
    root,
    ctx: {
      serverEntry: join(outDir, 'server', 'entry.js'),
      clientDir: join(outDir, 'client'),
      manifest,
      projectRoot: root,
      outDir,
    },
  };
}

function apiGatewayEvent(rawPath: string, method = 'GET'): unknown {
  return {
    version: '2.0',
    routeKey: `${method} ${rawPath}`,
    rawPath,
    rawQueryString: '',
    headers: { host: 'example.com' },
    isBase64Encoded: false,
    requestContext: {
      accountId: '1', apiId: 'a', domainName: 'example.com', domainPrefix: 'e',
      http: { method, path: rawPath, protocol: 'HTTP/1.1', sourceIp: '127.0.0.1', userAgent: 'test' },
      requestId: 'r', routeKey: `${method} ${rawPath}`, stage: 'prod', time: '', timeEpoch: 0,
    },
  };
}

/** Invoke the emitted handler in a real Node process, the way Lambda would. */
function invoke(handlerPath: string, rawPath: string, method = 'GET'): any {
  const source = `const mod = await import(${JSON.stringify(pathToFileURL(handlerPath).href)});
process.stdout.write(JSON.stringify(await mod.handler(${JSON.stringify(apiGatewayEvent(rawPath, method))})));`;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8' }));
}

describe('lambdaAdapter pages', () => {
  it('emits a handler that parses as ESM', async () => {
    // A generated file is not type-checked by anything. This exact handler
    // shipped once with `/\/+$/` collapsed to `//+$/` by the template literal
    // it is written in, and the only symptom was Runtime.UserCodeSyntaxError
    // from a live Lambda. `node --check` is the cheapest place to catch that.
    const { root, ctx } = scaffold();
    try {
      await lambdaAdapter().buildEnd(ctx);
      const handlerPath = join(root, 'dist', 'lambda', '__pages', 'index.js');
      expect(existsSync(handlerPath)).toBe(true);
      execFileSync(process.execPath, ['--check', handlerPath], { stdio: 'pipe' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('serves a server-mode page, runs its loader, and emits the loader payload', async () => {
    const { root, ctx } = scaffold();
    try {
      await lambdaAdapter().buildEnd(ctx);
      const result = invoke(join(root, 'dist', 'lambda', '__pages', 'index.js'), '/posts');

      expect(result.statusCode).toBe(200);
      expect(result.headers['content-type']).toContain('text/html');
      expect(result.body).toContain('LOADED:from-the-loader');
      expect(result.body).toContain('id="__VURA_LOADER__"');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves encoded text from both generated response writers', async () => {
    const { root, ctx } = scaffold();
    try {
      const response = `import { gzipSync } from 'node:zlib';
function compressed() {
  return new Response(gzipSync('hello'), { headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip' } });
}`;
      mkdirSync(join(root, 'src/api'), { recursive: true });
      writeFileSync(join(root, 'src/api/text.ts'), response + '\nexport const GET = compressed;');
      ctx.manifest.api.push({ filePath: 'src/api/text.ts', urlPattern: '/api/text', methods: ['GET'], kind: 'serverless', config: {} });
      await lambdaAdapter().buildEnd(ctx);
      const lambdaDir = join(root, 'dist/lambda');
      // Inject a compressed page response at the worker boundary. The real
      // page renderer emits identity HTML, so it cannot exercise this path.
      writeFileSync(join(lambdaDir, '__pages/pages.js'), response + '\nexport const matchesPage = () => true; export const handlePage = compressed;');
      for (const [dir, path] of [['api_text_get', '/api/text'], ['__pages', '/posts']]) {
        const result = invoke(join(lambdaDir, dir!, 'index.js'), path!);
        expect(result.headers['content-encoding']).toBe('gzip');
        expect(result.isBase64Encoded).toBe(true);
        expect(result.body).toBe(gzipSync('hello').toString('base64'));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('gives both generated handlers one copy of the event and result conversions', async () => {
    const { root, ctx } = scaffold();
    try {
      mkdirSync(join(root, 'src/api'), { recursive: true });
      writeFileSync(join(root, 'src/api/echo.ts'), `export async function POST(req: any) {
  return new Response(new Uint8Array([0, 1, 2, 255]), { headers: { 'content-type': 'image/png', 'x-echo': JSON.stringify(req.body) } });
}`);
      ctx.manifest.api.push({ filePath: 'src/api/echo.ts', urlPattern: '/api/echo', methods: ['POST'], kind: 'serverless', config: {} });
      await lambdaAdapter().buildEnd(ctx);
      const apiPath = join(root, 'dist/lambda/api_echo_post/index.js');
      const api = readFileSync(apiPath, 'utf8');
      const pages = readFileSync(join(root, 'dist/lambda/__pages/index.js'), 'utf8');
      for (const name of ['eventToRequest', 'isBinaryContentType', 'arrayBufferToBase64', 'responseToResult']) {
        const definition = new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n}`, 'g');
        const inApi = api.match(definition) ?? [];
        const inPages = pages.match(definition) ?? [];
        expect(inApi, name).toHaveLength(1);
        expect(inPages, name).toHaveLength(1);
        expect(inApi[0], name).toBe(inPages[0]);
      }

      const event = {
        ...(apiGatewayEvent('/api/echo', 'POST') as Record<string, unknown>),
        headers: { host: 'example.com', 'content-type': 'application/json' },
        body: Buffer.from('{"a":1}').toString('base64'),
        isBase64Encoded: true,
      };
      const result = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `const mod = await import(${JSON.stringify(pathToFileURL(apiPath).href)});
process.stdout.write(JSON.stringify(await mod.handler(${JSON.stringify(event)}, {})));`], { encoding: 'utf8' }));
      expect(result.headers['x-echo']).toBe('{"a":1}');
      expect(result.isBase64Encoded).toBe(true);
      expect(result.body).toBe(Buffer.from([0, 1, 2, 255]).toString('base64'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('sends a wasm or untyped byte body from a generated API handler base64, byte for byte', async () => {
    const { root, ctx } = scaffold();
    try {
      mkdirSync(join(root, 'src/api'), { recursive: true });
      writeFileSync(join(root, 'src/api/bytes.ts'), `export async function GET(req: any) {
  const bytes = new Uint8Array([0, 0x61, 0x73, 0x6d, 0x80, 0xff]);
  return req.query.typed ? new Response(bytes, { headers: { 'content-type': 'application/wasm' } }) : new Response(bytes);
}`);
      ctx.manifest.api.push({ filePath: 'src/api/bytes.ts', urlPattern: '/api/bytes', methods: ['GET'], kind: 'serverless', config: {} });
      await lambdaAdapter().buildEnd(ctx);
      const apiPath = join(root, 'dist/lambda/api_bytes_get/index.js');
      for (const rawQueryString of ['typed=1', '']) {
        const event = { ...(apiGatewayEvent('/api/bytes') as Record<string, unknown>), rawQueryString };
        const result = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `const mod = await import(${JSON.stringify(pathToFileURL(apiPath).href)});
process.stdout.write(JSON.stringify(await mod.handler(${JSON.stringify(event)}, {})));`], { encoding: 'utf8' }));
        expect(result.statusCode, rawQueryString).toBe(200);
        expect(result.isBase64Encoded, rawQueryString).toBe(true);
        expect(result.body, rawQueryString).toBe(Buffer.from([0, 0x61, 0x73, 0x6d, 0x80, 0xff]).toString('base64'));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('answers each asset extension with its own content type, base64 for binary ones', async () => {
    // The pages function keeps its own MIME table rather than core's
    // getMimeType, which answers .js as application/javascript with no
    // charset and knows no .map or .webmanifest. Swapping one for the other
    // changes these answers.
    const expected: Record<string, string> = {
      html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
      css: 'text/css; charset=utf-8', json: 'application/json; charset=utf-8', map: 'application/json; charset=utf-8',
      svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
      avif: 'image/avif', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf',
      txt: 'text/plain; charset=utf-8', xml: 'application/xml; charset=utf-8', webmanifest: 'application/manifest+json',
      pdf: 'application/pdf', PNG: 'image/png', bin: 'application/octet-stream',
    };
    const { root, ctx } = scaffold();
    try {
      for (const ext of Object.keys(expected)) writeFileSync(join(root, 'dist', 'static', `f.${ext}`), 'é');
      await lambdaAdapter().buildEnd(ctx);
      const handlerPath = join(root, 'dist', 'lambda', '__pages', 'index.js');
      const events = Object.keys(expected).map((ext) => apiGatewayEvent(`/f.${ext}`));
      const results = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `const mod = await import(${JSON.stringify(pathToFileURL(handlerPath).href)});
const out = [];
for (const event of ${JSON.stringify(events)}) out.push(await mod.handler(event));
process.stdout.write(JSON.stringify(out));`], { encoding: 'utf8' }));
      const actual = Object.fromEntries(Object.keys(expected).map((ext, i) => [ext, results[i].headers['content-type']]));
      expect(actual).toEqual(expected);
      for (const [i, ext] of Object.keys(expected).entries()) {
        const binary = !/^(text\/|application\/(json|xml|manifest\+json))/.test(expected[ext]!);
        expect(results[i].isBase64Encoded, ext).toBe(binary);
        expect(results[i].body, ext).toBe(binary ? Buffer.from('é').toString('base64') : 'é');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('serves prerendered pages and client bundles from its own asset copy', async () => {
    const { root, ctx } = scaffold();
    try {
      await lambdaAdapter().buildEnd(ctx);
      const handlerPath = join(root, 'dist', 'lambda', '__pages', 'index.js');

      const home = invoke(handlerPath, '/');
      expect(home.statusCode).toBe(200);
      expect(home.body).toContain('PRERENDERED HOME');

      const bundle = invoke(handlerPath, '/_then/pages/dashboard.abc.js');
      expect(bundle.statusCode).toBe(200);
      expect(bundle.headers['content-type']).toContain('text/javascript');

      const chunk = invoke(handlerPath, '/_then/pages/_chunks/chunk.ABCD2345.js');
      expect(chunk.statusCode).toBe(200);
      expect(chunk.headers['content-type']).toContain('text/javascript');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a path that escapes the asset root', async () => {
    const { root, ctx } = scaffold();
    try {
      await lambdaAdapter().buildEnd(ctx);
      // API Gateway forwards the raw path, and this handler sits on a
      // catch-all route, so traversal reaches it verbatim.
      const result = invoke(join(root, 'dist', 'lambda', '__pages', 'index.js'), '/../../index.js');
      expect(result.statusCode).toBe(404);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('splits the 404 the way the Node server does', async () => {
    const { root, ctx } = scaffold();
    try {
      await lambdaAdapter().buildEnd(ctx);
      const handlerPath = join(root, 'dist', 'lambda', '__pages', 'index.js');

      const pageMiss = invoke(handlerPath, '/nope');
      expect(pageMiss.statusCode).toBe(404);
      expect(pageMiss.headers['content-type']).toContain('text/html');

      const apiMiss = invoke(handlerPath, '/api/nope');
      expect(apiMiss.statusCode).toBe(404);
      expect(JSON.parse(apiMiss.body).error).toBe('Not Found');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('declares every page in the SAM template, plus a catch-all for assets', async () => {
    const { root, ctx } = scaffold();
    try {
      await lambdaAdapter().buildEnd(ctx);
      const template = readFileSync(join(root, 'dist', 'template.yaml'), 'utf-8');

      expect(template).toContain('VuraPagesFunction');
      expect(template).toContain('CodeUri: lambda/__pages/');
      expect(template).toContain('Path: /posts');
      expect(template).toContain('Path: /');
      // Serves /_then/ bundles and public/ files, and turns an unknown path
      // into the Node server's 404 page instead of API Gateway's 403.
      expect(template).toContain('Path: /{proxy+}');
      expect(template).toContain('Method: ANY');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('emits no pages function for a deployment with nothing but API routes', async () => {
    const { root, ctx } = scaffold();
    try {
      ctx.manifest.pages = [];
      rmSync(join(root, 'dist', 'static'), { recursive: true, force: true });
      await lambdaAdapter().buildEnd(ctx);
      expect(existsSync(join(root, 'dist', 'lambda', '__pages'))).toBe(false);
      expect(readFileSync(join(root, 'dist', 'template.yaml'), 'utf-8')).not.toContain('VuraPagesFunction');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('serves public/ files even when the project has no pages at all', async () => {
    // The Node server serves dist/public whether or not the project has pages,
    // and the Cloudflare adapter now does the same. A project with a public/
    // directory has a site surface even with no page routes.
    const { root, ctx } = scaffold();
    try {
      mkdirSync(join(root, 'dist', 'public'), { recursive: true });
      writeFileSync(join(root, 'dist', 'public', 'robots.txt'), 'User-agent: *\n');
      ctx.manifest.pages = [];
      rmSync(join(root, 'dist', 'static'), { recursive: true, force: true });
      await lambdaAdapter().buildEnd(ctx);

      const handlerPath = join(root, 'dist', 'lambda', '__pages', 'index.js');
      expect(existsSync(handlerPath)).toBe(true);
      const robots = invoke(handlerPath, '/robots.txt');
      expect(robots.statusCode).toBe(200);
      expect(robots.body).toContain('User-agent');

      const template = readFileSync(join(root, 'dist', 'template.yaml'), 'utf-8');
      expect(template).toContain('VuraPagesFunction');
      expect(template).toContain('Path: /{proxy+}');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails the build by name when a page cannot run in the neutral bundle', async () => {
    const { root, ctx } = scaffold(
      "import { readFileSync } from 'node:fs';\n" +
      "export const page = { mode: 'server' };\n" +
      'export default function P() { return readFileSync; }\n',
    );
    try {
      await expect(lambdaAdapter().buildEnd(ctx)).rejects.toThrow(/src\/pages\/posts\.tsx/);
      await expect(lambdaAdapter().buildEnd(ctx)).rejects.toThrow(/could not be bundled for AWS Lambda/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
