/**
 * Run the built CLI in a separate Node process. Vitest's own TS loader would
 * otherwise mask differences in how Node versions import TypeScript.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const BIN = process.env.VURA_TEST_CLI_BIN ?? fileURLToPath(new URL('../bin.js', import.meta.url));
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
  return spawnSync(process.execPath, [...nodeFlags, BIN, ...args], { cwd: root, encoding: 'utf8', timeout: 10_000 });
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

const configImportModes = process.features.typescript
  ? [
    { mode: 'native', nodeFlags: [] },
    { mode: 'fallback', nodeFlags: ['--no-experimental-strip-types'] },
  ]
  : [{ mode: 'fallback', nodeFlags: [] }];

describe.each(configImportModes)('TypeScript config imports ($mode)', ({ nodeFlags }) => {
  it('resolves a configured page relative to the nested helper that supplies its root', () => {
    const root = project({
      'vura.config.ts': `
        import { root, source } from './config/settings.ts';
        if (source !== new URL('./config/settings.ts', import.meta.url).href) throw new Error('Wrong helper URL');
        export default { root };
      `,
      'config/settings.ts': `
        import { fileURLToPath } from 'node:url';
        export const root: string = fileURLToPath(new URL('../alternate/', import.meta.url));
        export const source: string = import.meta.url;
      `,
      'alternate/src/pages/configured.tsx': 'export default function Page() { return null; }',
    });

    const run = cli(root, ['manifest', '--json'], nodeFlags);
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout).pages).toMatchObject([{ urlPattern: '/configured' }]);
  });

  it('resolves a bare import from the nested config directory', () => {
    const root = project({
      'vura.config.ts': `
        import { sourceDir } from './config/settings.ts';
        import { fileURLToPath } from 'node:url';
        export default { root: fileURLToPath(new URL(sourceDir, import.meta.url)) };
      `,
      'config/settings.ts': "import { directory } from 'fixture-config-root'; export const sourceDir: string = directory;",
      'config/node_modules/fixture-config-root/package.json': '{"type":"module","exports":{"import":"./index.js","require":"./commonjs.cjs"}}',
      'config/node_modules/fixture-config-root/index.js': "export const directory = './alternate/';",
      'alternate/src/pages/configured.tsx': 'export default function Page() { return null; }',
    });

    const run = cli(root, ['manifest', '--json'], nodeFlags);
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout).pages).toMatchObject([{ urlPattern: '/configured' }]);
  });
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
