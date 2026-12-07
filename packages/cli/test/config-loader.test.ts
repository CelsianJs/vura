/**
 * Run the built CLI in a separate Node process. Vitest's own TS loader would
 * otherwise mask differences in how Node versions import TypeScript.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const BIN = process.env.VURA_TEST_CLI_BIN ?? fileURLToPath(new URL('../bin.js', import.meta.url));
const NODE = process.env.VURA_TEST_NODE ?? process.execPath;
const roots: string[] = [];

function project(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'vura-config-loader-'));
  roots.push(root);
  for (const [path, content] of Object.entries({ 'package.json': '{"type":"module"}', ...files })) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

function cli(root: string, args: string[], nodeFlags: string[] = []) {
  return spawnSync(NODE, [...nodeFlags, BIN, ...args], { cwd: root, encoding: 'utf8', timeout: 10_000 });
}

function expectConfiguredBuild(cwd: string, root: string, nodeFlags: string[]) {
  const manifest = cli(cwd, ['manifest', '--json'], nodeFlags);
  const build = cli(cwd, ['build'], nodeFlags);
  expect(build.status, build.stderr).toBe(0);
  expect(manifest.status, manifest.stderr).toBe(0);
  expect(manifest.stderr).toBe('');
  const routes = JSON.parse(manifest.stdout).pages;
  expect(routes.map((page: { urlPattern: string }) => page.urlPattern)).toEqual(['/configured']);
  expect(JSON.parse(readFileSync(join(root, 'dist/manifest.json'), 'utf8')).pages).toEqual(routes);
  expect(readFileSync(join(root, 'dist/static/configured/index.html'), 'utf8')).toContain('configured page');
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('vura.config.ts', () => {
  it('uses a non-default project root from a config with a local TS import', () => {
    const root = project({
      'vura.config.ts': `
        import { sourceDir } from './settings.ts';
        import { fileURLToPath } from 'node:url';
        export default { root: fileURLToPath(new URL(sourceDir, import.meta.url)) };
      `,
      'settings.ts': "export const sourceDir: string = './alternate/';",
      'alternate/src/pages/configured.tsx': 'export default function Page() { return null; }',
    });

    const run = cli(root, ['manifest', '--json']);
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout).pages).toMatchObject([{ urlPattern: '/configured' }]);
    expect(readdirSync(root).sort()).toEqual(['alternate', 'package.json', 'settings.ts', 'vura.config.ts']);
  });

  it('keeps the workspace selected by a Node preload across loader startup', () => {
    const root = project({
      'workspace.cjs': "if (require('node:worker_threads').isMainThread) process.chdir('app');",
      'app/vura.config.ts': 'const cfg: object = {}; export default cfg;',
      'app/src/pages/configured.tsx': "export default function Page() { return 'configured page'; }",
      'app/app/vura.config.ts': 'const cfg: object = {}; export default cfg;',
      'app/app/src/pages/wrong.tsx': 'export default function Page() { return null; }',
    });
    const flags = ['--require', join(root, 'workspace.cjs')];
    const manifest = cli(root, ['manifest', '--json'], flags);
    expect(manifest.status, manifest.stderr).toBe(0);
    expect(JSON.parse(manifest.stdout).pages.map((page: { urlPattern: string }) => page.urlPattern)).toEqual(['/configured']);
    const build = cli(root, ['build'], flags);
    expect(build.status, build.stderr).toBe(0);
    expect(existsSync(join(root, 'app/dist/static/configured/index.html'))).toBe(true);
    expect(existsSync(join(root, 'app/app/dist'))).toBe(false);
  });

  it('stops on a config that throws and returns a JSON diagnostic for scripts', () => {
    const root = project({ 'vura.config.ts': "throw new Error('config exploded');\nexport default {};\n" });
    const run = cli(root, ['manifest', '--json']);
    expect(run.status).toBe(1);
    const message = '[vura] Could not load vura.config.ts: config exploded';
    expect(run.stderr).toContain(message);
    expect(JSON.parse(run.stdout)).toEqual({ error: { message } });
    expect(readdirSync(root).sort()).toEqual(['package.json', 'vura.config.ts']);
  });

  it.each(['build', 'dev', 'admin', 'manifest'])('stops vura %s on a checked invalid value', (command) => {
    const root = project({ 'vura.config.ts': 'const limit: number = -1; export default { api: { bodyLimit: limit } };' });
    const run = cli(root, [command]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('vura.config.ts api.bodyLimit must be a whole number of bytes');
    expect(readdirSync(root).sort()).toEqual(['package.json', 'vura.config.ts']);
  });

  it.each([
    ['a syntax error', 'export default {'],
    ['an unresolved import', "import './missing.ts'; export default {};"],
  ])('names the config on %s', (_description, source) => {
    const run = cli(project({ 'vura.config.ts': source }), ['manifest']);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('[vura] Could not load vura.config.ts:');
  });

  it('rejects a negative memory cache capacity before building', () => {
    const root = project({ 'vura.config.ts': 'export default { cache: { maxEntries: -1 } };' });
    const run = cli(root, ['build']);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('vura.config.ts cache.maxEntries must be a whole number of entries');
  });

  it('rejects a non-object default export', () => {
    const run = cli(project({ 'vura.config.ts': 'export default null;' }), ['manifest']);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('vura.config.ts must export a config object');
  });
});

const configImportModes = spawnSync(NODE, ['-p', 'Boolean(process.features.typescript)'], { encoding: 'utf8' }).stdout.trim() === 'true'
  ? [
    { mode: 'native', nodeFlags: [] },
    { mode: 'fallback', nodeFlags: ['--no-experimental-strip-types'] },
  ]
  : [{ mode: 'fallback', nodeFlags: [] }];

describe.each(configImportModes)('TypeScript config imports ($mode)', ({ nodeFlags }) => {
  const configuredPage = "export default function Page() { return 'configured page'; }";

  it('resolves a configured page relative to the nested helper that supplies its root', () => {
    const sandbox = project({
      'app # config/vura.config.ts': `
        import { root } from './config/settings.ts';
        export default { root };
      `,
      'app # config/config/settings.ts': `
        import { fileURLToPath } from 'node:url';
        export const root: string = fileURLToPath(new URL('../alternate/', import.meta.url));
      `,
      'app # config/alternate/src/pages/configured.tsx': configuredPage,
      'alternate/src/pages/wrong.tsx': "export default function Page() { return 'wrong page'; }",
    });

    const cwd = join(sandbox, 'app # config');
    expectConfiguredBuild(cwd, join(cwd, 'alternate'), nodeFlags);
    expect(existsSync(join(sandbox, 'alternate', 'dist'))).toBe(false);
  });

  it('resolves a bare import from the nested config directory', () => {
    const root = project({
      'vura.config.ts': `
        import { sourceDir } from './config/settings.ts';
        import { fileURLToPath } from 'node:url';
        export default { root: fileURLToPath(new URL(sourceDir, import.meta.url)) };
      `,
      'config/settings.ts': `
        import { directory } from 'fixture-config-root';
        import { marker } from './initialize.ts';
        if (!globalThis.fixtureConfigInitialized) throw new Error('An unused import lost its side effect');
        export const sourceDir: string = directory;
      `,
      'config/initialize.ts': 'export const marker: boolean = (globalThis.fixtureConfigInitialized = true);',
      'config/node_modules/fixture-config-root/package.json': '{"type":"module","exports":{"import":"./index.js","require":"./commonjs.cjs"}}',
      'config/node_modules/fixture-config-root/index.js': "export { default as directory } from './lookup/index.js';",
      'config/node_modules/fixture-config-root/lookup/package.json': '{"type":"commonjs"}',
      'config/node_modules/fixture-config-root/lookup/index.js': "module.exports = require('./directory');",
      'config/node_modules/fixture-config-root/lookup/directory.js': "module.exports = './alternate/';",
      'config/node_modules/fixture-config-root/lookup/directory.ts': "export default './wrong/';",
      'alternate/src/pages/configured.tsx': configuredPage,
    });

    expectConfiguredBuild(root, join(root, 'alternate'), nodeFlags);
  });

  it('loads a deferred TypeScript import when the adapter runs buildEnd', () => {
    const root = project({
      'vura.config.ts': `
        import { existsSync } from 'node:fs';
        import { join } from 'node:path';
        export default {
          adapter: {
            name: 'deferred-fixture',
            async buildEnd({ outDir, manifest, projectRoot }) {
              if (process.cwd() !== projectRoot || process.argv.slice(2).join(' ') !== 'build') {
                throw new Error('CLI working directory or arguments changed');
              }
              if (!existsSync(join(outDir, 'static/configured/index.html'))) throw new Error('Page output missing');
              const { emit } = await import('./late.ts');
              const unrelatedTypeScriptLoaded = await globalThis.tryUnrelatedImport();
              if (unrelatedTypeScriptLoaded !== Boolean(process.features.typescript)) throw new Error('Loader leaked outside the config graph');
              emit(outDir, manifest.pages[0].urlPattern);
            },
          },
        };
      `,
      'late.ts': `
        import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        export function emit(outDir: string, route: string) {
          writeFileSync(join(outDir, 'adapter.txt'), route);
        }
      `,
      'preload.mjs': `
        globalThis.tryUnrelatedImport = async () => {
          try {
            await import('./unrelated.ts');
            return true;
          } catch (error) {
            if (error.code === 'ERR_UNKNOWN_FILE_EXTENSION') return false;
            throw error;
          }
        };
      `,
      'unrelated.ts': 'export const value: number = 1;',
      'src/pages/configured.tsx': configuredPage,
    });

    expectConfiguredBuild(root, root, [...nodeFlags, '--import', pathToFileURL(join(root, 'preload.mjs')).href]);
    expect(readFileSync(join(root, 'dist/adapter.txt'), 'utf8')).toBe('/configured');
  });
});

it('rejects an invalid config import before emitting build output', () => {
  const root = project({
    'vura.config.ts': "import './missing-helper.ts'; export default {};",
    'src/pages/configured.tsx': "export default function Page() { return 'configured page'; }",
  });
  const run = cli(root, ['build']);
  expect(run.status).toBe(1);
  expect(run.stderr).toMatch(/Could not load vura\.config\.ts:.*missing-helper\.ts/);
  expect(existsSync(join(root, 'dist'))).toBe(false);
});

it('reports an unsupported CommonJS TypeScript helper before emitting build output', () => {
  const root = project({
    'vura.config.ts': "import config from './settings.cts'; export default config;",
    'settings.cts': 'const minify: boolean = false; module.exports = { build: { minify } };',
  });
  const fallback = configImportModes.find(({ mode }) => mode === 'fallback')!;
  const run = cli(root, ['build'], fallback.nodeFlags);
  expect(run.status).toBe(1);
  expect(run.stderr).toMatch(/Could not load vura\.config\.ts:.*settings\.cts.*compile it to \.cjs/);
  expect(existsSync(join(root, 'dist'))).toBe(false);
});

describe('JavaScript config', () => {
  it.each(['vura.config.js', 'vura.config.mjs'])('uses %s before TypeScript', (filename) => {
    const root = project({
      [filename]: "export default { root: new URL('./alternate', import.meta.url).pathname };",
      'vura.config.ts': "throw new Error('lower priority config');",
      'alternate/src/pages/configured.tsx': 'export default function Page() { return null; }',
    });
    const run = cli(root, ['manifest', '--json']);
    expect(run.status).toBe(0);
    expect(run.stderr).toBe('');
    expect(JSON.parse(run.stdout).pages).toMatchObject([{ urlPattern: '/configured' }]);
  });

  it('names the file when it fails to parse or throws', () => {
    const parse = cli(project({ 'vura.config.js': 'export default {\n' }), ['manifest', '--json']);
    expect(parse.status).toBe(1);
    expect(parse.stderr).toContain('[vura] Could not load vura.config.js: ');
    const thrown = cli(project({ 'vura.config.mjs': "throw new Error('config exploded');" }), ['manifest', '--json']);
    expect(thrown.status).toBe(1);
    expect(thrown.stderr).toContain('[vura] Could not load vura.config.mjs: config exploded');
  });

  it('uses defaults when no config exists', () => {
    const run = cli(project({ 'src/pages/index.tsx': 'export default function Page() { return null; }' }), ['manifest', '--json']);
    expect(run.status).toBe(0);
    expect(run.stderr).toBe('');
    expect(JSON.parse(run.stdout).pages).toMatchObject([{ urlPattern: '/' }]);
  });
});
