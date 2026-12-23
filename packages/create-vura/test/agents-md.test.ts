// The AGENTS.md written into every generated project.
//
// AGENTS.md teaches coding agents how the project works. A wrong claim there is
// worse than none: an agent writes code against it with confidence. So the
// claims that can drift are checked against the real thing:
//   - every file it lists exists in that template, and every source file the
//     template writes is listed;
//   - every `npm run` script and `vura` command and flag it names exists;
//   - its code examples type-check against the built packages, build with
//     `vura build`, and answer over HTTP the way their comments say.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildCommand } from '../../cli/src/commands/build.js';
import { getFiles, type ScaffoldOptions } from '../src/index.js';
import { listeningPort } from '../../core/test/listening-port.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const TSC = join(REPO_ROOT, 'node_modules/.bin/tsc');
const CLI_BIN = join(REPO_ROOT, 'packages/cli/bin.cjs');

const TEMPLATES: Array<[string, ScaffoldOptions]> = [
  ['default', {}],
  ['--hot', { hot: true }],
  ['--tasks', { tasks: true }],
  ['--hot --tasks', { hot: true, tasks: true }],
];

function section(markdown: string, heading: string): string {
  const start = markdown.indexOf(`\n## ${heading}\n`);
  expect(start, `AGENTS.md has a "${heading}" section`).toBeGreaterThan(-1);
  const end = markdown.indexOf('\n## ', start + 1);
  return markdown.slice(start, end === -1 ? undefined : end);
}

/** Fenced examples whose first line names the file they belong in. */
function examples(markdown: string): Array<{ path: string; code: string }> {
  return [...markdown.matchAll(/```tsx?\n\/\/ (src\/\S+)\n([\s\S]*?)```/g)].map((m) => ({ path: m[1]!, code: m[2]! }));
}

/** What `vura <command> --help` documents: its usage, flags included. */
function usageOf(command: string): string {
  return execFileSync(process.execPath, [CLI_BIN, command, '--help'], { encoding: 'utf8' });
}

describe('AGENTS.md in generated projects', () => {
  it.each(TEMPLATES)('%s writes AGENTS.md and a CLAUDE.md that imports it', (_name, options) => {
    const files = getFiles('demo-app', options);
    expect(files['AGENTS.md']).toMatch(/^# Working on demo-app\n/);
    expect(files['CLAUDE.md']).toBe('@AGENTS.md\n');
  });

  it.each(TEMPLATES)('%s: the layout lists exactly the files the template writes', (_name, options) => {
    const files = getFiles('demo-app', options);
    const layout = section(files['AGENTS.md']!, 'Layout');
    const bullets = layout.split('\n').filter((line) => line.startsWith('- ')).join('\n');
    const listed = [...bullets.matchAll(/`([\w./-]+\.(?:tsx?|js))`/g)].map((m) => m[1]!);
    expect(listed.length).toBeGreaterThan(5);
    for (const path of listed) expect(Object.keys(files), `AGENTS.md lists ${path}`).toContain(path);
    for (const path of Object.keys(files).filter((p) => p.startsWith('src/'))) {
      expect(listed, `${path} is missing from the AGENTS.md layout`).toContain(path);
    }
  });

  it.each(TEMPLATES)('%s: every script and vura command it names exists', (_name, options) => {
    const files = getFiles('demo-app', options);
    const markdown = files['AGENTS.md']!;
    const scripts = JSON.parse(files['package.json']!).scripts as Record<string, string>;
    const runs = [...markdown.matchAll(/`npm run ([\w:-]+)`/g)].map((m) => m[1]!);
    expect(runs.length).toBeGreaterThan(0);
    for (const script of runs) expect(scripts, `npm run ${script}`).toHaveProperty(script);

    const invocations = [...markdown.matchAll(/(?:npx @celsian\/vura-cli|npm run(?= dev --)) ([a-z]+)([^`|\n]*)/g)];
    expect(invocations.length).toBeGreaterThan(0);
    for (const [, command, rest] of invocations) {
      const usage = usageOf(command!);
      expect(usage, `vura ${command} --help`).toContain(`vura ${command}`);
      const sub = rest!.trim().match(/^([a-z]+)\b/)?.[1];
      if (sub) expect(usage, `vura ${command} ${sub}`).toContain(`vura ${command} ${sub}`);
      for (const [, flag] of rest!.matchAll(/(--[a-z-]+)/g)) expect(usage, `vura ${command} ${flag}`).toContain(flag);
    }
  });
});

describe('npx in generated projects', () => {
  // `vura` is the name of the command. Without an install npx takes it for the
  // name of a package.
  it.each(TEMPLATES)('%s: runs the CLI by the name of its package', (_name, options) => {
    const text = Object.values(getFiles('demo-app', options)).join('\n');
    const packages = [...text.matchAll(/\bnpx (?:-\S+ )*([@\w/-]+)/g)].map((m) => m[1]!);
    expect([...new Set(packages)]).toEqual(['@celsian/vura-cli']);
  });
});

describe('AGENTS.md examples against the real packages', () => {
  const markdown = getFiles('demo-app')['AGENTS.md']!;
  const found = examples(markdown);
  let root: string;
  let server: ReturnType<typeof spawn> | undefined;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'create-vura-agents-md-'));
    for (const [file, content] of Object.entries(getFiles('demo-app'))) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), content);
    }
    for (const { path, code } of found) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), code);
    }
    // Resolve the packages to this checkout's builds, as an installed project would.
    mkdirSync(join(root, 'node_modules', '@celsian'), { recursive: true });
    symlinkSync(join(REPO_ROOT, 'node_modules/what-framework'), join(root, 'node_modules/what-framework'), 'junction');
    symlinkSync(join(REPO_ROOT, 'packages/core'), join(root, 'node_modules/@celsian/vura-core'), 'junction');
  });

  afterAll(() => {
    server?.kill('SIGTERM');
    rmSync(root, { recursive: true, force: true });
  });

  it('has a loader page, an API route, an action and a page that calls it', () => {
    expect(found.map((e) => e.path)).toEqual([
      'src/pages/posts/[id].tsx',
      'src/api/items/[id].ts',
      'src/actions/todos.ts',
      'src/pages/todos.tsx',
    ]);
  });

  it('type-checks the examples with the project tsconfig', () => {
    writeFileSync(
      join(root, 'tsconfig.examples.json'),
      JSON.stringify({ extends: './tsconfig.json', compilerOptions: { noEmit: true, types: [] }, include: found.map((e) => e.path) }),
    );
    let output = '';
    try {
      execFileSync(TSC, ['-p', join(root, 'tsconfig.examples.json')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string };
      output = `${err.stdout ?? ''}${err.stderr ?? ''}`;
    }
    expect(output, 'AGENTS.md examples must type-check').toBe('');
  }, 60_000);

  it('builds them with vura build and serves them as described', async () => {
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
    // `node dist/server/entry.js` is a command AGENTS.md gives.
    expect(existsSync(join(root, 'dist/server/entry.js'))).toBe(true);
    expect(readFileSync(join(root, 'dist/static/todos/index.html'), 'utf8')).toContain('Add milk');

    server = spawn(process.execPath, ['dist/server/entry.js'], { cwd: root, env: { ...process.env, PORT: '0', NODE_ENV: 'production' }, stdio: ['ignore', 'pipe', 'pipe'] });
    const port = await listeningPort(server);
    const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`);

    const post = await get('/posts/1');
    expect(post.status).toBe(200);
    expect(await post.text()).toContain('<h1>Hello</h1>');
    expect((await get('/posts/2')).status).toBe(404);

    const item = await get('/api/items/1');
    expect(item.status).toBe(200);
    expect(await item.json()).toEqual({ id: '1', name: 'Ada' });
    const missing = await get('/api/items/2');
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain('No such item');
  }, 90_000);
});
