/**
 * `vura.config.ts` loading, run through the built CLI (`bin.js` -> `dist/`) as
 * a user runs it. In-process tests cannot see this: Vitest's own loader
 * imports TypeScript on every Node version, Node 20 included.
 *
 * Needs `pnpm build` first, like every test that runs `dist/`.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const BIN = fileURLToPath(new URL('../bin.js', import.meta.url));
const roots: string[] = [];

function manifestJson(config: string, filename = 'vura.config.ts'): { status: number | null; stdout: string; stderr: string } {
  const root = mkdtempSync(join(tmpdir(), 'vura-config-loader-'));
  roots.push(root);
  mkdirSync(join(root, 'src', 'pages'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(join(root, 'src', 'pages', 'index.tsx'), "export const page = { mode: 'static' };\nexport default function Home() { return null; }\n");
  writeFileSync(join(root, filename), config);
  return spawnSync(process.execPath, [BIN, 'manifest', '--json'], { cwd: root, encoding: 'utf8', timeout: 30_000 });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// Node 22.18 and later strip TypeScript types on import; Node 20 cannot import
// a .ts file at all.
const canImportTypeScript = Boolean((process.features as { typescript?: unknown }).typescript);

describe('vura.config.ts', () => {
  it.runIf(canImportTypeScript)('loads a TypeScript config', () => {
    const run = manifestJson("const pages: string = 'src/pages';\nexport default { pages: { dir: pages } };\n");
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout).pages).toHaveLength(1);
  });

  it.runIf(canImportTypeScript)('stops on a config that throws, instead of running with the defaults', () => {
    const run = manifestJson("throw new Error('config exploded');\nexport default {};\n");
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('Could not load vura.config.ts: config exploded');
    // Under --json the failure is also JSON on stdout, and nothing else is.
    expect(JSON.parse(run.stdout)).toEqual({ error: { message: '[vura] Could not load vura.config.ts: config exploded' } });
  });

  it.runIf(canImportTypeScript)('stops on an invalid value', () => {
    const run = manifestJson('export default { api: { bodyLimit: -1 } };\n');
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('api.bodyLimit must be a whole number of bytes');
  });

  it.runIf(!canImportTypeScript)('falls back to the defaults with a warning where Node cannot import TypeScript', () => {
    const run = manifestJson("throw new Error('never evaluated');\nexport default {};\n");
    expect(run.status).toBe(0);
    expect(run.stderr).toContain('cannot import vura.config.ts');
    expect(JSON.parse(run.stdout).pages).toHaveLength(1);
  });
});

describe('vura.config.js', () => {
  it('names the file when it fails to parse or throws', () => {
    const parse = manifestJson('export default {\n', 'vura.config.js');
    expect(parse.status).toBe(1);
    expect(parse.stderr).toContain('[vura] Could not load vura.config.js: ');
    const thrown = manifestJson("throw new Error('config exploded');\nexport default {};\n", 'vura.config.mjs');
    expect(thrown.status).toBe(1);
    expect(thrown.stderr).toContain('[vura] Could not load vura.config.mjs: config exploded');
  });
});
