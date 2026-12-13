import { fork } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { prepareImages } from '../../core/src/image-build.js';
import { listeningPort } from '../../core/test/listening-port.js';
import { buildCommand } from '../src/commands/build.js';

// Reuse the real encoder in the test toolchain, then make it a project
// dependency in the fixture. No production fallback to the toolchain.
const fromWrangler = createRequire(createRequire(import.meta.url).resolve('wrangler/package.json'));
const fromMiniflare = createRequire(fromWrangler.resolve('miniflare'));
const sharp = fromMiniflare('sharp');
const roots: string[] = [];

function project() {
  const root = mkdtempSync(join(tmpdir(), 'vura-build-images-'));
  roots.push(root);
  for (const path of ['node_modules/@celsian', 'src/pages', 'public']) mkdirSync(join(root, path), { recursive: true });
  for (const name of ['what-framework', '@celsian/vura-core']) {
    symlinkSync(fileURLToPath(new URL(`../node_modules/${name}`, import.meta.url)), join(root, 'node_modules', name), 'junction');
  }
  symlinkSync(dirname(dirname(fromMiniflare.resolve('sharp'))), join(root, 'node_modules/sharp'), 'junction');
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function build(root: string) {
  const cwd = process.cwd();
  process.chdir(root);
  try { await buildCommand([]); } finally { process.chdir(cwd); }
}

function photo(channel: number) {
  const data = Buffer.alloc(320 * 160 * 3);
  for (let i = 0; i < data.length; i++) data[i] = (i * 13 + Math.floor(i / 960) + channel) % 256;
  return sharp(data, { raw: { width: 320, height: 160, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
}

it('serves only real variants across static, hybrid, client, Node and managed Worker pages, including a warm rebuild', async () => {
  const root = project();
  const dist = join(root, 'dist');
  const read = (path: string) => readFileSync(join(dist, path), 'utf8');
  const original = await photo(7);
  writeFileSync(join(root, 'public/wave.png'), original);
  writeFileSync(join(root, 'vura.config.js'), `export default {
    images: { local: ['/wave.png'], widths: [640, 96, 192, 96] },
  };`);
  for (const mode of ['static', 'hybrid', 'client', 'server']) {
    writeFileSync(join(root, 'src/pages', mode + '.tsx'), `
      import Image from '@celsian/vura-core/image';
      export const page = { mode: '${mode}' };
      export default function Page() {
        return <main><Image src="/wave.png" alt="Wave" sizes="50vw" loading="eager" /></main>;
      }
    `);
  }
  vi.spyOn(console, 'log').mockImplementation(() => {});
  await build(root);
  const html = read('static/static/index.html');
  const srcset = html.match(/<source[^>]*srcset="([^"]+)"/)?.[1];
  expect(srcset).toMatch(/\.webp 96w, .*\.webp 192w, .*\.webp 320w$/);
  expect(html).toMatch(/<img[^>]+width="320" height="160"[^>]+sizes="50vw"[^>]+srcset="[^"]*\/wave.png 320w"[^>]+src="\/wave.png"/);
  expect(read('static/hybrid/index.html')).toContain(srcset);
  expect(readFileSync(join(dist, 'public/wave.png')).equals(original)).toBe(true);

  const child = fork(join(dist, 'server/entry.js'), [], {
    cwd: root, stdio: 'pipe', env: { ...process.env, PORT: '0', NODE_ENV: 'production' },
  });
  try {
    const base = 'http://127.0.0.1:' + await listeningPort(child);
    expect(await (await fetch(base + '/server')).text()).toContain(srcset);
    for (const candidate of srcset!.split(', ')) {
      const [url, descriptor] = candidate.split(' ');
      const response = await fetch(base + url);
      expect(response.headers.get('content-type')).toBe('image/webp');
      const bytes = Buffer.from(await response.arrayBuffer());
      const width = parseInt(descriptor);
      expect(await sharp(bytes).metadata()).toMatchObject({ width, height: width / 2, format: 'webp' });
      expect(bytes.length).toBeLessThan(original.length);
    }
  } finally {
    child.kill('SIGTERM');
  }

  // An in-process import shares What context with the test runner. Run
  // the self-contained function in the same isolated runtime as deployment.
  const { Miniflare, convertV4MiniflareOptions } = fromWrangler('miniflare');
  const dir = join(dist, 'functions/vura_pages');
  const options = {
    name: 'vura_pages', modulesRoot: dir,
    modules: [{ type: 'ESModule', path: join(dir, 'index.js'), contents: read('functions/vura_pages/index.js') }],
    compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
  };
  const worker = new Miniflare(convertV4MiniflareOptions?.(options) ?? options);
  try {
    const response = await worker.dispatchFetch('https://test.invalid/server');
    expect(await response.text()).toContain(srcset);
  } finally {
    await worker.dispose();
  }
  const client = read('static/client/index.html');
  const bundle = read('static' + client.match(/\/_then\/pages\/client\.[a-f0-9]+\.js/)![0]);
  const window = new Window({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  try {
    window.document.body.innerHTML = client.match(/<body[^>]*>([\s\S]*)<\/body>/)![1].replace(/<script[^>]*><\/script>/g, '');
    const script = window.document.createElement('script');
    script.type = 'module';
    script.textContent = bundle;
    window.document.body.appendChild(script);
    await window.happyDOM.waitUntilComplete();
    expect(window.document.querySelector('source')?.getAttribute('srcset')).toBe(srcset);
  } finally {
    await window.happyDOM.close();
  }

  // Only the pixels change: every cached page stage needs new content URLs.
  writeFileSync(join(root, 'public/wave.png'), await photo(83));
  await build(root);
  const updated = read('static/static/index.html').match(/<source[^>]*srcset="([^"]+)"/)![1];
  expect(updated).not.toBe(srcset);
  for (const path of ['static/hybrid/index.html', 'server/pages/server.js', 'functions/vura_pages/index.js']) {
    expect(read(path)).toContain(updated);
  }
  const newBundle = read('static/client/index.html').match(/\/_then\/pages\/client\.[a-f0-9]+\.js/)![0];
  expect(read('static' + newBundle)).toContain(updated);
}, 30_000);

it('skips mislabeled and animated content, and does not resize an already tiny WebP', async () => {
  const root = project();
  const out = join(root, 'dist');
  const image = await photo(1);
  writeFileSync(join(root, 'public/fake.jpg'), image);
  writeFileSync(join(root, 'public/other.png'), '<svg/>');
  const animated = Buffer.from(image);
  animated.write('acTL', 12, 'ascii');
  writeFileSync(join(root, 'public/animated.png'), animated);
  const frames = Buffer.alloc(8 * 16 * 3).fill(255, 8 * 8 * 3);
  const webp = await sharp(frames, { raw: { width: 8, height: 16, channels: 3, pageHeight: 8 } })
    .webp({ delay: [50, 50], loop: 0 }).toBuffer();
  expect((await sharp(webp).metadata()).pages).toBe(2);
  writeFileSync(join(root, 'public/animated.webp'), webp);
  writeFileSync(join(root, 'public/tiny.webp'), await sharp(image).resize(12).webp().toBuffer());
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const result = await prepareImages(root, out, { local: ['/fake.jpg', '/other.png', '/animated.png', '/animated.webp', '/tiny.webp'] });
  expect(result).toEqual({ '/tiny.webp': { width: 12, height: 6 } });
  expect(warn).toHaveBeenCalledTimes(4);
  expect(existsSync(join(out, 'static/_then/images'))).toBe(false);
});

it('uses the displayed dimensions of a rotated JPEG and keeps the original when no variant wins', async () => {
  const root = project();
  const out = join(root, 'dist');
  const jpeg = await sharp(await photo(10)).withMetadata({ orientation: 6 }).jpeg({ quality: 95 }).toBuffer();
  writeFileSync(join(root, 'public/portrait.jpg'), jpeg);
  const result = await prepareImages(root, out, { local: ['/portrait.jpg'], widths: [80, 240] });
  const portrait = result['/portrait.jpg'];
  expect(portrait).toMatchObject({ width: 160, height: 320 });
  expect(portrait.srcset).toMatch(/\.jpeg 80w, \/portrait.jpg 160w$/);
  const url = portrait.srcset!.split(' ')[0];
  expect(await sharp(join(out, 'static', url)).metadata()).toMatchObject({ width: 80, height: 160 });

  // A highly compressible original: a lossy re-encode need not save bytes.
  const flat = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'black' } })
    .webp({ lossless: true }).toBuffer();
  writeFileSync(join(root, 'public/flat.webp'), flat);
  const fallback = await prepareImages(root, out, { local: ['/flat.webp'], widths: [16] });
  expect(fallback['/flat.webp'].srcset).toBeUndefined();
});
