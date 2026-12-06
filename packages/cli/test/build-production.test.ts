import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { Window } from 'happy-dom';
import { buildCommand } from '../src/commands/build.js';

// A suggestion from What's development-only error catalogue. The production
// build of what-core ships error codes and templates without suggestions or
// code examples; the source build, which a bundle inlines unless it resolves
// the `production` condition, ships the whole catalogue.
const DEV_ONLY_ERROR_TEXT = 'An effect is writing to a signal it also reads';

const tempRoots = new Set<string>();

afterEach(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
    tempRoots.delete(root);
  }
});

const COUNTER_PAGE = `
import { useSignal } from 'what-framework';
export const page = { mode: 'client', title: 'Counter' };
export default function CounterProbe() {
  const count = useSignal(0);
  return <main><output>{() => count()}</output><button onClick={() => count(count() + 1)}>+</button></main>;
}
`;

async function buildCounterApp(
  config?: string,
  { page = COUNTER_PAGE, files = {} }: { page?: string; files?: Record<string, string> } = {},
): Promise<{ root: string; js: string; html: string; bundlePath: string }> {
  const root = mkdtempSync(join(tmpdir(), 'vura-cli-build-production-'));
  tempRoots.add(root);
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(fileURLToPath(new URL('../node_modules/what-framework', import.meta.url)), join(root, 'node_modules/what-framework'), 'junction');
  mkdirSync(join(root, 'src', 'pages'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');
  if (config) writeFileSync(join(root, 'vura.config.js'), config);
  writeFileSync(join(root, 'src', 'pages', 'counter.tsx'), page);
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

  const html = readFileSync(join(root, 'dist', 'static', 'counter', 'index.html'), 'utf8');
  const script = html.match(/\/_then\/pages\/counter\.[a-f0-9]{12}\.js/)![0];
  const bundlePath = join(root, 'dist', 'static', script.slice(1));
  return { root, js: readFileSync(bundlePath, 'utf8'), html, bundlePath };
}

describe('vura build production browser bundles', () => {
  it('are minified, fold What dev mode away and leave out the development error catalogue', async () => {
    const { js } = await buildCounterApp();

    // Minified: no esbuild module path comments, local names mangled.
    expect(js).not.toMatch(/^\/\/ (src|node_modules)\//m);
    expect(js).not.toContain('function CounterProbe(');
    // `__WHAT_DEV__` was defined as false, so nothing reads the global.
    expect(js).not.toContain('__WHAT_DEV__');
    expect(js).not.toContain(DEV_ONLY_ERROR_TEXT);
  }, 30_000);

  it('define __WHAT_DEV__ as false for every module, as What documents for production builds', async () => {
    // A What-ecosystem library that reads the flag the way what-core's own
    // source tier does. What's production export no longer reads it, but a
    // library resolved through its source still does, and its dev branch has
    // to fold away in a production bundle.
    const devOnly = 'dev-only branch of a library';
    const { js } = await buildCounterApp(undefined, {
      files: {
        'node_modules/dev-flag-lib/package.json': JSON.stringify({ name: 'dev-flag-lib', type: 'module', exports: './index.js' }),
        'node_modules/dev-flag-lib/index.js': `/* global __WHAT_DEV__ */
const __DEV__ = typeof __WHAT_DEV__ === 'boolean' ? __WHAT_DEV__ : true;
export function label() { return __DEV__ ? '${devOnly}' : 'production'; }
`,
      },
      page: COUNTER_PAGE.replace("import { useSignal } from 'what-framework';", "import { useSignal } from 'what-framework';\nimport { label } from 'dev-flag-lib';")
        .replace('<main>', '<main title={label()}>'),
    });

    expect(js).toContain('production');
    expect(js).not.toContain(devOnly);
  }, 30_000);

  it('still mount and react to input', async () => {
    const { js, html } = await buildCounterApp();

    const window = new Window({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
    try {
      window.document.body.innerHTML = html.match(/<body[^>]*>([\s\S]*)<\/body>/)![1].replace(/<script[^>]*><\/script>/g, '');
      const script = window.document.createElement('script');
      script.type = 'module';
      script.textContent = js;
      window.document.body.appendChild(script);
      await window.happyDOM.waitUntilComplete();

      expect(window.document.querySelector('#loading')).toBeNull();
      expect(window.document.querySelector('output')?.textContent).toBe('0');
      (window.document.querySelector('button') as unknown as { click(): void }).click();
      await window.happyDOM.waitUntilComplete();
      expect(window.document.querySelector('output')?.textContent).toBe('1');
    } finally {
      await window.happyDOM.close();
    }
  }, 30_000);

  it('get brotli and gzip copies for the Node server, and none for an adapter or with build.precompress: false', async () => {
    const node = await buildCounterApp();
    // Copies of the bundle as written, not of an earlier pass over it.
    const bundle = readFileSync(node.bundlePath);
    expect(brotliDecompressSync(readFileSync(node.bundlePath + '.br')).equals(bundle)).toBe(true);
    expect(gunzipSync(readFileSync(node.bundlePath + '.gz')).equals(bundle)).toBe(true);

    const adapter = await buildCounterApp(`export default { adapter: { name: 'probe', async buildEnd() {} } };\n`);
    expect(existsSync(adapter.bundlePath + '.br')).toBe(false);
    const optedOut = await buildCounterApp('export default { build: { precompress: false } };\n');
    expect(existsSync(optedOut.bundlePath + '.gz')).toBe(false);
  }, 60_000);

  it('keep production mode but skip minification with build.minify: false', async () => {
    const { js } = await buildCounterApp('export default { build: { minify: false } };\n');

    expect(js).toMatch(/^\/\/ src\/pages\/counter\.tsx$/m);
    expect(js).toContain('function CounterProbe(');
    expect(js).not.toContain('__WHAT_DEV__');
    expect(js).not.toContain(DEV_ONLY_ERROR_TEXT);
  }, 30_000);
});
