import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, fork } from 'node:child_process';
import { listeningPort } from '../../core/test/listening-port.js';
import { buildCommand } from '../src/commands/build.js';
import { unknownFlag } from '../src/usage.js';

const cwd = process.cwd();
let root = '';
function fixture() {
  root = mkdtempSync(join(tmpdir(), 'vura-pages-only-'));
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(fileURLToPath(new URL('../node_modules/what-framework', import.meta.url)), join(root, 'node_modules/what-framework'), 'junction');
  mkdirSync(join(root, 'src/pages'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, 'src/pages/index.tsx'), "export const page = { mode: 'server' }; export default function Home(){return <main>Preview</main>}");
  process.chdir(root);
}

afterEach(() => {
  process.chdir(cwd);
  if (root) rmSync(root, { recursive: true, force: true });
  root = '';
});

describe('Worker pages build target', () => {
  it('puts responsive page hints above the body on Node, in emitted HTML and both worker targets', async () => {
    fixture();
    const srcset = '/media/hero/41a2d95f85061330c660-746.webp 746w, /hero.webp?v=1&k=2 960w';
    const hero = { srcset, sizes: 'min(45.834vw, 640px)', media: '(min-width: 768px)' };
    const page = (mode: string, streaming = false) => `
      export const page = { mode: '${mode}', streaming: ${streaming}, imagePreloads: ${JSON.stringify([hero, hero])} };
      export default function Home(){return <img src="/hero.webp" srcset="${srcset}" sizes="${hero.sizes}" />}`;
    const verify = (body: string) => {
      const [head, content] = body.split('</head>');
      expect(head!.match(/rel="preload"/g)).toHaveLength(1);
      expect(head).toContain('imagesrcset="' + srcset.replace('&', '&amp;') + '"');
      expect(head).toContain('imagesizes="' + hero.sizes + '" media="' + hero.media + '"');
      expect(content).not.toContain('rel="preload"');
      expect(content).toContain('<img');
    };
    writeFileSync('src/pages/index.tsx', page('server'));
    writeFileSync('src/pages/live.tsx', page('server', true));
    writeFileSync('src/pages/about.tsx', page('static'));
    await buildCommand([]);
    verify(readFileSync('dist/static/about/index.html','utf8'));
    const node = fork(join(root, 'dist/server/entry.js'), [], { stdio: 'pipe', env: { PORT: '0' } });
    try {
      const port = await listeningPort(node);
      for (const path of ['/', '/live']) verify(await (await fetch('http://127.0.0.1:' + port + path)).text());
    } finally { node.kill(); }
    rmSync('src/pages/about.tsx');
    for (const target of ['normal', 'only']) {
      if (target === 'only') await buildCommand(['--worker-pages-only']);
      expect(JSON.parse(readFileSync('dist/manifest.json', 'utf8')).vuraVersion).toMatch(/^\d+\.\d+\.\d+/);
      // Run the emitted module in its own isolate, without the test runner's copy of What.
      const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
        import worker from './dist/functions/vura_pages/index.js';
        const pages = [];
        for (const path of ['/', '/live']) {
          const res = await worker.fetch(new Request('https://fixture.test' + path));
          if (res.status !== 200) throw new Error(path + ' HTTP ' + res.status);
          pages.push(await res.text());
        }
        console.log(JSON.stringify(pages));
      `], { encoding: 'utf8', cwd: root });
      const pages: string[] = JSON.parse(output);
      expect(pages).toHaveLength(2);
      pages.forEach(verify);
    }
  }, 30000);

  it('can switch from the normal Node build and back without stale output', async () => {
    fixture();
    expect(unknownFlag('build', ['--worker-pages-only'])).toBeFalsy();
    await buildCommand([]);
    expect(existsSync('dist/server/entry.js')).toBe(true);
    const cached = '.vura/cache/build/platform-functions/vura_pages/index.js';
    expect(readFileSync(cached, 'utf8')).toContain('Preview');
    writeFileSync(cached, '');
    await buildCommand(['--worker-pages-only']);
    expect(existsSync('dist/server/entry.js')).toBe(false);
    expect(existsSync('dist/functions/_sources')).toBe(false);
    expect(existsSync('dist/functions/vura_pages/index.js')).toBe(true);
    expect(readFileSync('dist/functions/vura_pages/index.js', 'utf8')).toContain('Preview');
    expect(JSON.parse(readFileSync('dist/manifest.json','utf8')).functions[0].routes[0].pattern).toBe('/');
    await buildCommand([]);
    expect(existsSync('dist/server/entry.js')).toBe(true);
    expect(readFileSync('dist/functions/vura_pages/index.js', 'utf8')).toContain('Preview');
    expect(readFileSync(cached, 'utf8')).toContain('Preview');
  }, 15000);
  it('rebuilds when a cached Worker changes without changing size', async () => {
    fixture();
    await buildCommand([]);
    const cached = '.vura/cache/build/platform-functions/vura_pages/index.js';
    const original = readFileSync(cached, 'utf8');
    const modified = original.replaceAll('Preview', 'Damaged');
    expect(modified).not.toBe(original);
    writeFileSync(cached, modified);
    await buildCommand([]);
    expect(readFileSync('dist/functions/vura_pages/index.js', 'utf8')).toContain('Preview');
    expect(readFileSync(cached, 'utf8')).toContain('Preview');
  }, 15000);
  it.each(['dedicated', 'api', 'middleware', 'disabled', 'adapter', 'codegen', 'node-only'])('refuses %s without publishing over an existing dist', async kind => {
    fixture();
    mkdirSync('dist');
    writeFileSync('dist/manifest.json', 'previous');
    if (kind === 'dedicated') writeFileSync('src/pages/index.tsx', "export const page = { mode: 'server', compute: { class: 'dedicated' } }; export default function Home(){return <main/>}");
    if (kind === 'api') {
      mkdirSync('src/api');
      writeFileSync('src/api/data.ts', 'export function GET() { return null }');
    }
    if (kind === 'middleware') writeFileSync('src/middleware.ts', 'export function middleware() {}');
    if (kind === 'disabled') writeFileSync('vura.config.js', 'export default { build: { workerFunctions: false } };');
    if (kind === 'node-only') writeFileSync('src/pages/mixed.tsx', "import { DatabaseSync } from 'node:sqlite'; export const page = { mode: 'server' }; export default function Mixed(){return <main>{String(DatabaseSync)}</main>}");
    if (kind === 'codegen') writeFileSync('src/pages/mixed.tsx', "export const page = { mode: 'server', compute: { class: 'function' } }; export default function Mixed(){return <main>{new Function('return 5')()}</main>}");
    if (kind === 'adapter') writeFileSync('vura.config.js', 'export default { adapter: { name: "custom", buildEnd(){} } };');
    await expect(buildCommand(['--worker-pages-only'])).rejects.toThrow(/worker-pages-only/);
    expect(readFileSync('dist/manifest.json','utf8')).toBe('previous');
  });
});
