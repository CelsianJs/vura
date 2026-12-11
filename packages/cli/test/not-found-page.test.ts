import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { NOT_FOUND_HTML } from '@celsian/vura-core';
import { buildCommand } from '../src/commands/build.js';

// A static host (the Vura edge) answers a path with no file from
// dist/static/404.html. Without it, an unmatched page path got the edge's JSON
// 404 on Vura while the Node server rendered the HTML 404 page.

const roots = new Set<string>();
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.clear();
});

const PAGE = `export const page = { mode: 'static', title: 'Home' };
export default function Home() { return <main>home</main>; }
`;
const API = `export const route = { compute: { class: 'function' } };
export function GET(req, reply) { return reply.json({ ok: true }); }
`;

async function buildApp(files: Record<string, string>): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'vura-cli-not-found-'));
  roots.add(root);
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(fileURLToPath(new URL('../node_modules/what-framework', import.meta.url)), join(root, 'node_modules/what-framework'), 'junction');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), content);
  }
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
  return join(root, 'dist');
}

describe('vura build 404 page', () => {
  it('writes the Node server 404 page to dist/static/404.html for an app with pages', async () => {
    const dist = await buildApp({ 'src/pages/index.tsx': PAGE });
    expect(readFileSync(join(dist, 'static', '404.html'), 'utf8')).toBe(NOT_FOUND_HTML);
  }, 60_000);

  it('uses the app’s own public/404.html, which the edge only finds at the static root', async () => {
    const dist = await buildApp({ 'src/pages/index.tsx': PAGE, 'public/404.html': '<h1>mine</h1>' });
    expect(readFileSync(join(dist, 'static', '404.html'), 'utf8')).toBe('<h1>mine</h1>');
    expect(readFileSync(join(dist, 'public', '404.html'), 'utf8')).toBe('<h1>mine</h1>');
  }, 60_000);

  it('uses a legacy src/public/404.html the same way', async () => {
    const dist = await buildApp({ 'src/pages/index.tsx': PAGE, 'src/public/404.html': '<h1>legacy</h1>' });
    expect(readFileSync(join(dist, 'static', '404.html'), 'utf8')).toBe('<h1>legacy</h1>');
  }, 60_000);

  it('writes it for the Vura adapter, which deploys to the same edge', async () => {
    const dist = await buildApp({
      'src/pages/index.tsx': PAGE,
      'vura.config.js': "export default { adapter: { name: 'vura', async buildEnd() {} } };\n",
    });
    expect(readFileSync(join(dist, 'static', '404.html'), 'utf8')).toBe(NOT_FOUND_HTML);
  }, 60_000);

  it('writes none for an API-only app, whose unmatched paths stay JSON', async () => {
    const dist = await buildApp({ 'src/api/hello.ts': API });
    expect(existsSync(join(dist, 'static', '404.html'))).toBe(false);
  }, 60_000);

  it('writes none for an adapter that answers unmatched paths itself', async () => {
    const dist = await buildApp({
      'src/pages/index.tsx': PAGE,
      'vura.config.js': "export default { adapter: { name: 'cloudflare', async buildEnd() {} } };\n",
    });
    expect(existsSync(join(dist, 'static', '404.html'))).toBe(false);
  }, 60_000);
});
