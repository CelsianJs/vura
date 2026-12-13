import { fork } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildManifest } from '@celsian/vura-core/build';
import { listeningPort } from '../../core/test/listening-port.js';
import { buildCommand } from '../src/commands/build.js';

let root: string;
function write(file: string, contents: string) {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), contents);
}
const read = (file: string) => readFileSync(join(root, 'dist', file), 'utf8');
const urls = () => JSON.parse(read('manifest.json')).pages.map((p: { urlPattern: string }) => p.urlPattern).sort();
async function build() {
  const cwd = process.cwd();
  process.chdir(root);
  try { await buildCommand([]); }
  finally { process.chdir(cwd); }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'vura-paths-'));
  mkdirSync(join(root, 'node_modules/@celsian'), { recursive: true });
  for (const name of ['what-framework', '@celsian/vura-core']) {
    symlinkSync(fileURLToPath(new URL('../node_modules/' + name, import.meta.url)), join(root, 'node_modules', name), 'junction');
  }
  write('package.json', '{"type":"module"}');
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const hybrid = `
  import { readFileSync } from 'node:fs';
  import { useLoaderData } from '@celsian/vura-core';
  export const page = { mode: 'hybrid' };
  export async function getStaticPaths() {
    const slugs = JSON.parse(readFileSync('slugs.json', 'utf8'));
    return { paths: slugs.map(slug => ({ params: { slug } })), fallback: false };
  }
  export function loader({ params, url, request }) {
    if (request) throw new Error('unexpected request');
    return { label: params.slug + '@' + url };
  }
  export default function Post({ params }) {
    const { label } = useLoaderData();
    return <button onClick={e => e.currentTarget.textContent = params.slug + ':' + label}>{label}</button>;
  }
`;

it('scans without evaluating, serves concrete URLs, and hydrates page and layout params from one bundle', async () => {
  write('src/pages/posts/[slug].tsx', hybrid);
  write('src/pages/posts/_layout.tsx', `
    import { useLoaderData } from '@celsian/vura-core';
    export function loader({ params, url }) { return params.slug + ' ' + url; }
    export default function Layout({ params, children }) {
      const data = useLoaderData();
      return <section title={params.slug} onClick={e => e.currentTarget.title = params.slug + ':' + data}>{children}</section>;
    }
  `);
  write('src/pages/docs/[...rest].tsx', `
    import { readFileSync } from 'node:fs';
    import { useLoaderData } from '@celsian/vura-core';
    const rest = readFileSync('guide.txt', 'utf8');
    export const page = { mode: 'static' };
    export const getStaticPaths = () => ({ paths: [{ params: { rest } }] });
    export function loader({ params, url }) { return params.rest + '@' + url; }
    export default function Guide({ params }) { return <main>{params.rest + ':' + useLoaderData()}</main>; }
  `);
  // Imports would already throw: neither data file exists during the scan.
  expect((await buildManifest(root, {})).pages.map(p => p.urlPattern).sort()).toEqual(['/docs/*rest', '/posts/:slug']);
  write('guide.txt', 'setup/first steps');
  write('slugs.json', '["one","two","v1.2"]');
  const warn = vi.spyOn(console, 'warn');
  await build();
  expect(warn.mock.calls.flat().join(' ')).not.toMatch(/literal prerendered|getStaticPaths/);
  expect(urls()).toEqual(['/docs/setup/first%20steps', '/posts/one', '/posts/two', '/posts/v1.2']);
  expect(existsSync(join(root, 'dist/static/posts/:slug'))).toBe(false);
  expect(existsSync(join(root, 'dist/static/docs/*rest'))).toBe(false);
  const child = fork(join(root, 'dist/server/entry.js'), [], {
    cwd: root, stdio: 'pipe', env: { ...process.env, PORT: '0', NODE_ENV: 'production' },
  });
  try {
    const base = 'http://127.0.0.1:' + await listeningPort(child);
    const guide = await (await fetch(base + '/docs/setup/first%20steps')).text();
    expect(guide).toContain('<main>setup/first steps:setup/first steps@/docs/setup/first%20steps</main>');
    expect(guide).not.toContain('/_then/pages/');
    expect((await fetch(base + '/posts/missing')).status).toBe(404);
    const scripts = new Set<string>();
    for (const slug of ['one', 'two', 'v1.2']) {
      const html = await (await fetch(base + '/posts/' + slug)).text();
      expect(html).toContain('<section title="' + slug + '"><button>' + slug + '@/posts/' + slug + '</button>');
      const src = html.match(/<script type="module" src="([^"]+)"/)![1];
      scripts.add(src);
      const js = await (await fetch(base + src)).text();
      expect(js).not.toMatch(/slugs\.json|node:fs/);
      const win = new Window({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
      try {
        win.document.body.innerHTML = html.match(/<body[^>]*>([\s\S]*)<\/body>/)![1].replace(/<script[^>]*><\/script>/g, '');
        const button = win.document.querySelector('button')!;
        const script = win.document.createElement('script');
        script.type = 'module';
        script.textContent = js;
        win.document.body.appendChild(script);
        await win.happyDOM.waitUntilComplete();
        expect(win.document.querySelector('button')).toBe(button);
        button.click();
        expect(button.textContent).toBe(slug + ':' + slug + '@/posts/' + slug);
        expect(win.document.querySelector('section')!.title).toBe(slug + ':' + slug + ' /posts/' + slug);
      } finally { await win.happyDOM.close(); }
    }
    expect(scripts.size).toBe(1);
  } finally { child.kill('SIGTERM'); }
}, 30_000);

it('refreshes paths on warm builds and leaves the previous build intact on collision', async () => {
  write('src/pages/posts/[slug].tsx', hybrid);
  write('src/pages/posts/fixed.tsx', 'export default function Fixed() { return <main>fixed</main>; }');
  write('slugs.json', '["old"]');
  await build();
  const cache = join(root, '.vura/cache/build/prerender.json');
  const before = statSync(cache).mtimeMs;
  expect(urls()).toEqual(['/posts/fixed', '/posts/old']);
  write('slugs.json', '["new"]');
  await build();
  expect(statSync(cache).mtimeMs).toBe(before);
  expect(urls()).toEqual(['/posts/fixed', '/posts/new']);
  expect(existsSync(join(root, 'dist/static/posts/old'))).toBe(false);
  write('slugs.json', '["fixed"]');
  await expect(build()).rejects.toThrow(/collision.*\/posts\/fixed/);
  expect(read('static/posts/new/index.html')).toContain('new@/posts/new');
  expect(read('static/posts/fixed/index.html')).toContain('<main>fixed</main>');
  write('slugs.json', '[]');
  await build();
  expect(urls()).toEqual(['/posts/fixed']);
  expect(existsSync(join(root, 'dist/static/posts/new'))).toBe(false);
}, 30_000);

it('rejects a build-only Node import that is actually used in a browser component', async () => {
  write('src/pages/posts/[slug].tsx', hybrid.replace('const { label } = useLoaderData();', "const label = readFileSync('secret');"));
  await expect(build()).rejects.toThrow(/node:fs.*browser code/);
});

it('rejects a generated URL shadowed by a public file before publishing', async () => {
  write('src/pages/posts/[slug].tsx', hybrid);
  write('slugs.json', '["hello"]');
  write('public/posts/hello', 'authored file');
  await expect(build()).rejects.toThrow(/collision.*\/posts\/hello.*public/);
  expect(existsSync(join(root, 'dist'))).toBe(false);
});
