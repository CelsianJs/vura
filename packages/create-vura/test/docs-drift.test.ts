// The docs and the scaffold README name files, commands and flags that the
// code defines. Each of those claims is checked here against the code, so a
// rename in one place fails a test instead of shipping a wrong sample:
//   - every "as emitted" sample in docs-site/pages is the file create-vura
//     writes, byte for byte;
//   - the getting-started file tree lists exactly the default scaffold;
//   - every `vura <command>` in a shell block, in the docs or the scaffold
//     README, is a real command, subcommand and flag;
//   - the CLI reference has a section for every command and names its flags.

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { USAGE } from '../../cli/src/usage.js';
import { getFiles } from '../src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const PAGES = join(REPO_ROOT, 'docs-site/pages');

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? markdownFiles(join(dir, entry.name)) : entry.name.endsWith('.md') ? [join(dir, entry.name)] : [],
  );
}

const pages = markdownFiles(PAGES).map((file) => ({ name: relative(PAGES, file), text: readFileSync(file, 'utf8') }));

/** Shell lines from fenced `sh`/`bash` blocks, comments and prompts removed. */
function shellLines(markdown: string): string[] {
  return [...markdown.matchAll(/```(?:sh|bash|shell)\n([\s\S]*?)```/g)]
    .flatMap((m) => m[1]!.split('\n'))
    .map((line) => line.replace(/#.*$/, '').replace(/^\$\s*/, '').trim())
    .filter(Boolean);
}

/** Every `vura <command> ...` invocation on a shell line (also after `&&`, and as `npx @celsian/vura-cli <command>`). */
function invocations(line: string): Array<{ command: string; rest: string }> {
  return [...line.matchAll(/(?:^|\s)(?<!create\s)(?:npx\s+@celsian\/vura-cli|vura)\s+([a-z][a-z-]*)([^&|;]*)/g)].map((m) => ({
    command: m[1]!,
    rest: m[2]!.trim(),
  }));
}

function checkInvocation(where: string, command: string, rest: string): void {
  const usage = USAGE[command];
  expect(usage, `${where}: \`vura ${command}\` is not a vura command`).toBeDefined();
  const sub = rest.match(/^([a-z][a-z-]*)\b/)?.[1];
  const subcommands = usage!.usage.map((u) => u.split(/\s+/)[2]).filter((w) => w && /^[a-z]/.test(w));
  if (sub && subcommands.length > 0) {
    expect(subcommands, `${where}: \`vura ${command} ${sub}\` is not a subcommand`).toContain(sub);
  }
  const flags = new Set(usage!.flags.map((f) => f.name).concat(['--help', '-h']));
  for (const [, flag] of rest.matchAll(/(?:^|\s)(--[a-z][a-z-]*)/g)) {
    expect(flags.has(flag!), `${where}: \`vura ${command}\` takes no ${flag}`).toBe(true);
  }
}

describe('docs samples match what create-vura writes', () => {
  const files = getFiles('my-app');

  it('every "as emitted" sample is the scaffold file', () => {
    let checked = 0;
    for (const { name, text } of pages) {
      for (const m of text.matchAll(/as emitted[^\n]*\n+```tsx?\n\/\/ (src\/\S+)\n([\s\S]*?)```/g)) {
        const [, path, code] = m;
        expect(Object.keys(files), `${name}: ${path} is not a scaffold file`).toContain(path);
        expect(code, `${name}: the ${path} sample differs from what create-vura writes`).toBe(files[path!]);
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(2);
  });

  it('the getting-started tree lists exactly the default scaffold, and counts it right', () => {
    const page = pages.find((p) => p.name === 'ladder/0-create.md')!.text;
    const tree = page.match(/```\nmy-app\/\n([\s\S]*?)```/)![1]!;
    const listed: string[] = [];
    const stack: string[] = [];
    for (const line of tree.split('\n')) {
      const m = line.match(/^([│ ]*)(?:├──|└──) ([^\s←]+)/);
      if (!m) continue;
      const depth = m[1]!.length / 4;
      stack.length = depth;
      if (m[2]!.endsWith('/')) stack.push(m[2]!);
      else listed.push(stack.join('') + m[2]!);
    }
    expect(listed.sort()).toEqual(Object.keys(files).sort());
    const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen'];
    expect(page).toContain(`emits ${words[listed.length]} files`);
  });
});

describe('commands named in docs exist', () => {
  it('every `vura` invocation in a docs shell block is a real command, subcommand and flag', () => {
    let checked = 0;
    for (const { name, text } of pages) {
      for (const line of shellLines(text)) {
        for (const { command, rest } of invocations(line)) {
          checkInvocation(`${name}: ${line}`, command, rest);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(20);
  });

  it('every `vura` invocation in the scaffold README is a real command', () => {
    for (const options of [{}, { hot: true, tasks: true }]) {
      const readme = getFiles('my-app', options)['README.md']!;
      const lines = shellLines(readme).concat([...readme.matchAll(/`((?:npx @celsian\/vura-cli|vura) [^`]+)`/g)].map((m) => m[1]!));
      const found = lines.flatMap((line) => invocations(line).map((i) => ({ ...i, line })));
      expect(found.length).toBeGreaterThan(0);
      for (const { command, rest, line } of found) checkInvocation(`README.md: ${line}`, command, rest);
      // `npx` runs a package the project has installed: in a new project, only the CLI.
      for (const line of lines) {
        for (const [, name] of line.matchAll(/npx\s+([^\s`]+)/g)) expect(name, `README.md: ${line}`).toBe('@celsian/vura-cli');
      }
    }
  });

  it('the CLI reference has a section for every command and names every flag', () => {
    const reference = pages.find((p) => p.name === 'reference/cli.md')!.text;
    const sections = reference.split(/\n(?=## )/);
    for (const [command, usage] of Object.entries(USAGE)) {
      const heading = new RegExp(`^## [^\\n]*\`vura ${command}\\b`);
      const own = sections.filter((section) => heading.test(section)).join('\n');
      expect(own, `reference/cli.md has no section for vura ${command}`).not.toBe('');
      for (const flag of usage.flags) {
        expect(own, `reference/cli.md does not document vura ${command} ${flag.name}`).toContain(flag.name);
      }
    }
  });
});
