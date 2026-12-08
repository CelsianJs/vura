/**
 * The built CLI (`bin.cjs` -> `dist/`), run as a user runs it: help, errors and
 * exit codes, and which modules each command loads. `vura --help` must load no
 * command module, and `vura build` must not load the dev server, deploy, admin
 * or the server runtime behind `@celsian/vura-core`'s package root.
 *
 * Needs `pnpm build` first, like every test that runs `dist/`.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const BIN = fileURLToPath(new URL('../bin.cjs', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'vura-cli-bin-'));

// A loader hook that appends the URL of every module Node loads to a file.
// `module.register` runs it on the hooks thread, on Node 20 and 22 alike.
writeFileSync(
  join(dir, 'hooks.mjs'),
  `import { appendFileSync } from 'node:fs';
export async function load(url, context, nextLoad) {
  appendFileSync(process.env.VURA_TEST_MODULE_LOG, url + '\\n');
  return nextLoad(url, context);
}
`,
);
writeFileSync(
  join(dir, 'register.mjs'),
  `import { register } from 'node:module';
register(${JSON.stringify(pathToFileURL(join(dir, 'hooks.mjs')).href)});
`,
);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

let runs = 0;

function vura(args: string[], config?: string) {
  const cwd = mkdtempSync(join(dir, 'project-'));
  if (config !== undefined) {
    mkdirSync(join(cwd, 'node_modules', '@celsian'), { recursive: true });
    symlinkSync(fileURLToPath(new URL('../../core', import.meta.url)), join(cwd, 'node_modules', '@celsian', 'vura-core'), 'junction');
    writeFileSync(join(cwd, 'vura.config.js'), config);
  }
  const log = join(dir, `modules-${++runs}.log`);
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(join(dir, 'register.mjs')).href, BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, VURA_TEST_MODULE_LOG: log, NO_COLOR: '1' },
    timeout: 30_000,
  });
  const modules = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, modules };
}

const commandModules = (modules: string[]) => modules.filter((url) => url.includes('/dist/commands/'));
// Core as installed from npm, or as the workspace package it links to here.
const CORE_DIST = /\/(@celsian\/vura-core|packages\/core)\/dist\//;

it('the CLI is built', () => {
  expect(existsSync(fileURLToPath(new URL('../dist/index.js', import.meta.url)))).toBe(true);
});

describe('vura --help', () => {
  it('prints the global help, exits 0 and loads no command module', () => {
    for (const flag of ['--help', '-h']) {
      const { code, stdout, modules } = vura([flag]);
      expect(code).toBe(0);
      expect(stdout).toContain('Commands:');
      expect(stdout).toContain('vura dev [--port <n>] [--host <addr>]');
      expect(modules.some((url) => url.endsWith('/dist/index.js'))).toBe(true);
      expect(commandModules(modules)).toEqual([]);
      expect(modules.filter((url) => CORE_DIST.test(url))).toEqual([]);
    }
  });

  it('prints the global help with no command at all', () => {
    const { code, stdout } = vura([]);
    expect(code).toBe(0);
    expect(stdout).toContain('Commands:');
  });
});

describe('vura --version', () => {
  it('prints the CLI version, exits 0, and loads no command or core module', () => {
    const expected = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version as string;
    for (const flag of ['--version', '-v']) {
      const { code, stdout, modules } = vura([flag]);
      expect(code).toBe(0);
      expect(stdout.trim()).toBe(`vura v${expected}`);
      expect(commandModules(modules)).toEqual([]);
      expect(modules.filter((url) => CORE_DIST.test(url))).toEqual([]);
    }
  });
});

describe('vura <command> --help', () => {
  it('prints that command\'s usage, exits 0 and loads no command module', () => {
    const { code, stdout, modules } = vura(['build', '--help']);
    expect(code).toBe(0);
    expect(stdout).toContain('vura build: Build the project into dist/ for production');
    expect(stdout).not.toContain('Commands:');
    expect(commandModules(modules)).toEqual([]);
  });

  it('deploy --help names its flags', () => {
    const { code, stdout } = vura(['deploy', '-h']);
    expect(code).toBe(0);
    expect(stdout).toContain('--project-id <id>');
  });
});

describe('errors', () => {
  it('an unknown command exits 1, names it and prints the global help', () => {
    const { code, stdout, stderr, modules } = vura(['nope']);
    expect(code).toBe(1);
    expect(stderr).toContain('Unknown command: nope');
    expect(stdout).toContain('Commands:');
    expect(commandModules(modules)).toEqual([]);
  });

  it('a name inherited from Object.prototype is an unknown command too', () => {
    for (const name of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      const { code, stderr } = vura([name]);
      expect(code, name).toBe(1);
      expect(stderr, name).toContain(`Unknown command: ${name}`);
    }
  });

  it('an unknown flag exits 1, names the flag and the help to read, and runs nothing', () => {
    const { code, stdout, stderr, modules } = vura(['build', '--nope']);
    expect(code).toBe(1);
    expect(stderr).toContain('Unknown flag for vura build: --nope');
    expect(stderr).toContain('Run `vura build --help` for its flags.');
    expect(stdout).toBe('');
    expect(commandModules(modules)).toEqual([]);
  });

  it('a value given with = exits 1 and says how to pass it', () => {
    const { code, stderr } = vura(['dev', '--port=3001']);
    expect(code).toBe(1);
    expect(stderr).toContain('vura dev takes --port and its value as two arguments: --port 3001');
  });
});

describe('vura build', () => {
  it('builds an empty project loading only the build command and the build-time half of core', () => {
    const { code, stdout, stderr, modules } = vura(['build']);
    expect(stderr).not.toContain('✘');
    expect(code).toBe(0);
    expect(stdout).toContain('Build complete');

    const loaded = commandModules(modules).map((url) => url.slice(url.indexOf('/dist/commands/') + '/dist/commands/'.length));
    expect(loaded).toContain('build.js');
    for (const other of ['dev.js', 'dev-bundles.js', 'standalone-reload.js', 'deploy.js', 'admin.js', 'login.js', 'teams.js', 'projects.js', 'tasks.js', 'routes.js', 'runtime.js', 'manifest.js']) {
      expect(loaded, other).not.toContain(other);
    }
    // The package root re-exports the server runtime: Celsian, JWT, ISR.
    expect(modules.filter((url) => CORE_DIST.test(url)).length).toBeGreaterThan(0);
    expect(modules.filter((url) => CORE_DIST.test(url) && url.endsWith('/dist/index.js'))).toEqual([]);
    expect(modules.filter((url) => /\/(@celsian\/core|jose|what-isr)\//.test(url))).toEqual([]);
  });

  const rootIndex = (modules: string[]) => modules.filter((url) => CORE_DIST.test(url) && url.endsWith('/dist/index.js'));

  it('a config that imports defineConfig from @celsian/vura-core/config, as the scaffold writes it, keeps the server runtime out', () => {
    const { code, stdout, modules } = vura(['build'], `import { defineConfig } from '@celsian/vura-core/config';\n\nexport default defineConfig({});\n`);
    expect(code).toBe(0);
    expect(stdout).toContain('Build complete');
    expect(modules.some((url) => url.endsWith('/dist/config-api.js'))).toBe(true);
    expect(rootIndex(modules)).toEqual([]);
  });

  it('a config that imports the package root still builds, and loads it', () => {
    const { code, stdout, modules } = vura(['build'], `import { defineConfig } from '@celsian/vura-core';\n\nexport default defineConfig({});\n`);
    expect(code).toBe(0);
    expect(stdout).toContain('Build complete');
    expect(rootIndex(modules)).toHaveLength(1);
  });
});
