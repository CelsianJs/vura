/**
 * A client page under a layout that has a loader.
 *
 * The layout calls useLoaderData() in the browser. Static and hybrid pages
 * embed their layouts' loader data at build time; a client page used to embed
 * nothing, so the layout read undefined and the page showed "Something went
 * wrong" in production and in `vura dev`. Each test runs the page's real
 * browser bundle against the HTML the server sent.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { buildManifest } from '@celsian/vura-core';
import { buildCommand } from '../src/commands/build.js';
import { startStandaloneServer } from '../src/commands/dev.js';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const files: Record<string, string> = {
  'package.json': JSON.stringify({ type: 'module' }) + '\n',
  // No loader, and a browser global at module scope: the build must not
  // import this layout, or Node throws "window is not defined".
  'src/pages/_layout.tsx': `const width = window.innerWidth;
export default function Root({ children }) { return <div class="root" data-width={String(width)}>{children}</div>; }
`,
  'src/pages/account/_layout.tsx': `import { useLoaderData } from '@celsian/vura-core';
export async function loader() { return { crumb: 'Account home', at: new Date(0) }; }
export default function AccountLayout({ children }) {
  const data = useLoaderData();
  return <section><nav class="crumb">{data.crumb}</nav><time>{data.at}</time>{children}</section>;
}
`,
  'src/pages/account/item.tsx': `import { useSignal } from 'what-framework';
export const page = { mode: 'client', title: 'Item' };
export default function Item() {
  const count = useSignal(0);
  return <main><output>{() => count()}</output><button onClick={() => count(count() + 1)}>+</button></main>;
}
`,
};

let root: string | undefined;
let server: Awaited<ReturnType<typeof startStandaloneServer>> | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

async function writeApp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'vura-client-layout-loader-'));
  await mkdir(join(dir, 'node_modules'), { recursive: true });
  await mkdir(join(dir, 'node_modules', '@celsian'), { recursive: true });
  await symlink(join(repo, 'node_modules', 'what-framework'), join(dir, 'node_modules', 'what-framework'));
  await symlink(join(repo, 'packages', 'core'), join(dir, 'node_modules', '@celsian', 'vura-core'));
  for (const [file, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await writeFile(join(dir, file), content);
  }
  return dir;
}

/** Load the document body with its loader payload, run the bundle, and return the window. */
async function mount(html: string, js: string): Promise<Window> {
  const window = new Window({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  const errors: unknown[] = [];
  window.console.error = (...args: unknown[]) => { errors.push(args); };
  window.document.body.innerHTML = html.match(/<body[^>]*>([\s\S]*)<\/body>/)![1].replace(/<script[^>]*><\/script>/g, '');
  const script = window.document.createElement('script');
  script.type = 'module';
  script.textContent = js;
  window.document.body.appendChild(script);
  await window.happyDOM.waitUntilComplete();
  expect(errors).toEqual([]);
  return window;
}

async function expectLayoutData(window: Window): Promise<void> {
  const doc = window.document;
  expect(doc.querySelector('[role="alert"]')).toBeNull();
  expect(doc.querySelector('#loading')).toBeNull();
  expect(doc.querySelector('.root')).not.toBeNull();
  expect(doc.querySelector('.crumb')?.textContent).toBe('Account home');
  expect(doc.querySelector('time')?.textContent).toBe('1970-01-01T00:00:00.000Z');
  // The page itself still mounts and reacts inside the layout.
  (doc.querySelector('button') as unknown as { click(): void }).click();
  await window.happyDOM.waitUntilComplete();
  expect(doc.querySelector('output')?.textContent).toBe('1');
}

describe('client page under a layout with a loader', () => {
  it('gets the layout data embedded by vura build', async () => {
    root = await writeApp();
    const cwd = process.cwd();
    const log = console.log;
    process.chdir(root);
    console.log = () => {};
    try {
      await buildCommand([]);
    } finally {
      console.log = log;
      process.chdir(cwd);
    }

    const html = await readFile(join(root, 'dist', 'static', 'account', 'item', 'index.html'), 'utf8');
    // Only the layout with a loader has data; the page's own segment is absent.
    expect(html).toContain('<script id="__VURA_LOADER__" type="application/json">{"layout:1":{"crumb":"Account home"');
    expect(html).not.toContain('"page"');
    const script = html.match(/\/_then\/pages\/account\/item\.[a-f0-9]{12}\.js/)![0];
    const window = await mount(html, await readFile(join(root, 'dist', 'static', script.slice(1)), 'utf8'));
    try {
      await expectLayoutData(window);
    } finally {
      await window.happyDOM.close();
    }
  }, 60_000);

  it('gets the same layout data from vura dev', async () => {
    root = await writeApp();
    server = await startStandaloneServer(await buildManifest(root), { projectRoot: root, host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    const html = await (await fetch(`${base}/account/item`)).text();
    expect(html).toContain('<script id="__VURA_LOADER__" type="application/json">{"layout:1":{"crumb":"Account home"');
    const script = html.match(/\/_then\/pages\/account\/item\.js/)![0];
    const window = await mount(html, await (await fetch(base + script)).text());
    try {
      await expectLayoutData(window);
    } finally {
      await window.happyDOM.close();
    }
  }, 60_000);

  it('fails the build naming the page when a layout loader throws', async () => {
    root = await writeApp();
    await writeFile(join(root, 'src/pages/account/_layout.tsx'), `export async function loader() { throw new Error('account service down'); }
export default function AccountLayout({ children }) { return <section>{children}</section>; }
`);
    const cwd = process.cwd();
    const log = console.log;
    process.chdir(root);
    console.log = () => {};
    try {
      await expect(buildCommand([])).rejects.toThrow(/src\/pages\/account\/item\.tsx \(\/account\/item\) failed to render at build time: account service down/);
    } finally {
      console.log = log;
      process.chdir(cwd);
    }
  }, 60_000);
});
