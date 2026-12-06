import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { buildCommand } from '../src/commands/build.js';

const tempRoots = new Set<string>();

afterEach(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
    tempRoots.delete(root);
  }
});

describe('CLI build page-mode outputs', () => {
  it('emits deployable static HTML and browser modules for client and hybrid pages', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vura-cli-build-modes-'));
    tempRoots.add(root);
    mkdirSync(join(root, 'node_modules'));
    symlinkSync(fileURLToPath(new URL('../node_modules/what-framework', import.meta.url)), join(root, 'node_modules/what-framework'), 'junction');
    mkdirSync(join(root, 'src', 'pages'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');
    writeFileSync(join(root, 'src', 'pages', 'dashboard.tsx'), `
export const page = { mode: 'client', title: 'Dashboard' };
export default function Dashboard() {
  return <main>Dashboard app</main>;
}
`);
    writeFileSync(join(root, 'src', 'pages', 'blog.tsx'), `
export const page = { mode: 'hybrid', title: 'Blog' };
export default function Blog() {
  return <article>Hybrid blog</article>;
}
`);

    const cwd = process.cwd();
    process.chdir(root);
    const log = console.log;
    console.log = () => {};
    try {
      await buildCommand([]);
    } finally {
      console.log = log;
      process.chdir(cwd);
    }

    const dashboardHtml = readFileSync(join(root, 'dist', 'static', 'dashboard', 'index.html'), 'utf8');
    const blogHtml = readFileSync(join(root, 'dist', 'static', 'blog', 'index.html'), 'utf8');

    expect(dashboardHtml).toContain('<title>Dashboard</title>');
    expect(dashboardHtml).toContain('<div id="loading">Loading...</div>');
    const dashboardScript = dashboardHtml.match(/\/_then\/pages\/dashboard\.([a-f0-9]{12})\.js/)?.[0];
    expect(dashboardScript).toBeTruthy();
    expect(existsSync(join(root, 'dist', 'static', dashboardScript!.slice(1)))).toBe(true);

    expect(blogHtml).toContain('<title>Blog</title>');
    // `toContain('Hybrid blog')` alone passed for years while the page actually
    // rendered `<undefined>Hybrid blog</undefined>`, because the fixture used a
    // `type` key and What's vnode is keyed by `tag`. Assert the element too.
    expect(blogHtml).toContain('<article>Hybrid blog</article>');
    const blogScript = blogHtml.match(/\/_then\/pages\/blog\.([a-f0-9]{12})\.js/)?.[0];
    expect(blogScript).toBeTruthy();
    expect(existsSync(join(root, 'dist', 'static', blogScript!.slice(1)))).toBe(true);

    // Regression: the emitted browser bundles must actually BOOT the page.
    // A bundle that only does `export default Component` leaves the client
    // shell at "Loading..." forever — nothing ever calls mount/hydrate.
    const dashboardJs = readFileSync(join(root, 'dist', 'static', dashboardScript!.slice(1)), 'utf8');
    const blogJs = readFileSync(join(root, 'dist', 'static', blogScript!.slice(1)), 'utf8');
    // Production bundles are minified, so the wrapper is recognised by its
    // boot-error string literal, which names the boot call it guards.
    // build-production.test.ts runs a bundle and checks that it mounts.
    expect(dashboardJs).toContain('[vura] page failed to mount:');
    expect(blogJs).toContain('[vura] page failed to hydrate:');
  }, 10000);

  it('runs the adapter after the pages are rendered and public/ is copied', async () => {
    // The adapter ran fourth of nine, before the page render, so an adapter
    // that reads dist/static — which is what serving prerendered pages on
    // Cloudflare and Lambda requires — saw nothing on a clean build and the
    // PREVIOUS build's HTML on a dirty one. Both targets shipped API-only
    // artifacts while the build printed the full page table.
    const root = mkdtempSync(join(tmpdir(), 'vura-cli-build-order-'));
    tempRoots.add(root);
    mkdirSync(join(root, 'node_modules'));
    symlinkSync(fileURLToPath(new URL('../node_modules/what-framework', import.meta.url)), join(root, 'node_modules/what-framework'), 'junction');
    mkdirSync(join(root, 'src', 'pages'), { recursive: true });
    mkdirSync(join(root, 'public'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');
    writeFileSync(join(root, 'public', 'robots.txt'), 'User-agent: *\n');
    writeFileSync(join(root, 'src', 'pages', 'index.tsx'), `
export const page = { mode: 'static', title: 'Home' };
export default function Home() {
  return <h1>Home</h1>;
}
`);
    writeFileSync(join(root, 'vura.config.js'), `
import { writeFileSync, symlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export default {
  adapter: {
    name: 'ordering-probe',
    async buildEnd(ctx) {
      writeFileSync(join(ctx.outDir, 'what-the-adapter-saw.json'), JSON.stringify({
        prerenderedHome: existsSync(join(ctx.outDir, 'static', 'index.html')),
        publicCopied: existsSync(join(ctx.outDir, 'public', 'robots.txt')),
      }));
    },
  },
};
`);

    const cwd = process.cwd();
    process.chdir(root);
    const log = console.log;
    console.log = () => {};
    try {
      await buildCommand([]);
    } finally {
      console.log = log;
      process.chdir(cwd);
    }

    const seen = JSON.parse(readFileSync(join(root, 'dist', 'what-the-adapter-saw.json'), 'utf8'));
    expect(seen).toEqual({ prerenderedHome: true, publicCopied: true });
  }, 10000);
});
