import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { publishPackages } from './package-list.mjs';

const execFileAsync = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temporaryDirectories = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function publicNames() {
  const names = [];
  for (const packagePath of publishPackages) {
    const pkg = JSON.parse(await readFile(join(root, packagePath, 'package.json'), 'utf8'));
    if (!pkg.private) names.push(pkg.name);
  }
  return names;
}

// A fake npm that keeps each package's published versions and dist-tags in a
// JSON file. `stuck` packages accept `dist-tag add` without moving the tag;
// `denied` ones fail it.
async function fixture({ unpublished = [], stuck = [], denied = [], markPrivate = [] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'vura-dist-tag-'));
  temporaryDirectories.push(dir);
  const bin = join(dir, 'bin');
  await mkdir(bin);
  const names = await publicNames();
  for (const packagePath of publishPackages) {
    const pkg = JSON.parse(await readFile(join(root, packagePath, 'package.json'), 'utf8'));
    await mkdir(join(dir, packagePath), { recursive: true });
    await writeFile(join(dir, packagePath, 'package.json'), JSON.stringify({ name: pkg.name, version: '0.0.0-test', private: pkg.private || markPrivate.includes(pkg.name) }));
  }
  const statePath = join(dir, 'state.json');
  const callsPath = join(dir, 'calls.jsonl');
  await writeFile(statePath, JSON.stringify(Object.fromEntries(names.map((name) => [name, {
    versions: unpublished.includes(name) ? ['0.11.0'] : ['0.11.0', '0.12.0'],
    tags: { latest: '0.11.0' },
  }]))));
  await writeFile(join(bin, 'npm'), `#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + '\\n');
const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8'));
const split = (spec) => { const at = spec.lastIndexOf('@'); return at > 0 ? [spec.slice(0, at), spec.slice(at + 1)] : [spec, undefined]; };
if (args[0] === 'view' && args[2] === 'version') {
  const [name, version] = split(args[1]);
  if (state[name]?.versions.includes(version)) { console.log(JSON.stringify(version)); process.exit(0); }
  console.error('npm ERR! code E404'); process.exit(1);
}
if (args[0] === 'view' && args[2] === 'dist-tags') {
  if (!state[args[1]]) { console.error('npm ERR! code E404'); process.exit(1); }
  console.log(JSON.stringify(state[args[1]].tags)); process.exit(0);
}
if (args[0] === 'dist-tag' && args[1] === 'add') {
  const [name, version] = split(args[2]);
  if (${JSON.stringify(denied)}.includes(name)) { console.error('npm ERR! code E403'); process.exit(1); }
  if (!${JSON.stringify(stuck)}.includes(name)) state[name].tags[args[3]] = version;
  writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(state));
  process.exit(0);
}
console.error('Unexpected fake npm command'); process.exit(99);
`, { mode: 0o755 });
  return {
    names,
    state: async () => JSON.parse(await readFile(statePath, 'utf8')),
    calls: async () => existsSync(callsPath) ? (await readFile(callsPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)) : [],
    run: (env = {}, args = []) => execFileAsync(process.execPath, [join(root, 'scripts/move-dist-tag.mjs'), ...args], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
        NODE_AUTH_TOKEN: '', NPM_TOKEN: '', NPM_DIST_TAG: '', VURA_DIST_TAG_DRY_RUN: '0',
        VURA_DIST_TAG_VERSION: '0.12.0', VURA_DIST_TAG_VERIFY_ATTEMPTS: '2', VURA_DIST_TAG_VERIFY_DELAY_MS: '0',
        ...env,
      },
    }),
  };
}

const adds = (calls) => calls.filter((args) => args[0] === 'dist-tag');

describe('move-dist-tag', () => {
  it('moves latest on every public package, then confirms each one', async () => {
    const f = await fixture();
    const { stdout } = await f.run();
    expect(f.names).toHaveLength(9);
    expect(adds(await f.calls())).toEqual(f.names.map((name) => ['dist-tag', 'add', `${name}@0.12.0`, 'latest']));
    for (const name of f.names) expect((await f.state())[name].tags).toEqual({ latest: '0.12.0' });
    expect(stdout).toContain('latest points at 0.12.0 on all 9 packages.');
  });

  it('leaves a private package alone', async () => {
    const f = await fixture({ markPrivate: ['@celsian/vura-vite-plugin'] });
    await f.run();
    const moved = adds(await f.calls()).map((args) => args[2]);
    expect(moved).toHaveLength(8);
    expect(moved).not.toContain('@celsian/vura-vite-plugin@0.12.0');
  });

  it('moves only the named tag', async () => {
    const f = await fixture();
    await f.run({ NPM_DIST_TAG: 'next' });
    for (const name of f.names) expect((await f.state())[name].tags).toEqual({ latest: '0.11.0', next: '0.12.0' });
  });

  it('skips a package whose tag already points at the version, so a rerun is safe', async () => {
    const f = await fixture();
    await f.run();
    const before = adds(await f.calls()).length;
    await f.run();
    expect(adds(await f.calls())).toHaveLength(before);
  });

  it('moves nothing when one package lacks the version', async () => {
    const f = await fixture({ unpublished: ['create-vura'] });
    await expect(f.run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('0.12.0 is not published for: create-vura') });
    expect(adds(await f.calls())).toEqual([]);
  });

  it('fails and names a package whose tag did not move', async () => {
    const f = await fixture({ stuck: ['@celsian/vura-core'] });
    await expect(f.run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('latest does not point at 0.12.0 on: @celsian/vura-core (latest=0.11.0)') });
    expect((await f.state())['@celsian/vura-cli'].tags.latest).toBe('0.12.0');
  });

  it('fails and names a package whose dist-tag add was refused, after trying the rest', async () => {
    const f = await fixture({ denied: ['@celsian/vura-contract'] });
    const error = await f.run().catch((caught) => caught);
    expect(error).toMatchObject({ code: 1 });
    expect(error.stderr).toContain('on: @celsian/vura-contract (latest=0.11.0)');
    expect(error.stderr).toContain('npm dist-tag add failed for: @celsian/vura-contract (E403)');
    expect(adds(await f.calls())).toHaveLength(9);
  });

  it('changes nothing on a dry run', async () => {
    const f = await fixture();
    const { stdout } = await f.run({ VURA_DIST_TAG_DRY_RUN: '1' });
    expect(adds(await f.calls())).toEqual([]);
    expect(stdout).toContain('dry-run=yes');
    expect(stdout).toContain('@celsian/vura-core: would move latest from 0.11.0 to 0.12.0');
    for (const name of f.names) expect((await f.state())[name].tags).toEqual({ latest: '0.11.0' });
  });

  it.each([
    [{ VURA_DIST_TAG_VERSION: '' }, 'VURA_DIST_TAG_VERSION must be an exact published version'],
    [{ VURA_DIST_TAG_VERSION: 'v0.12.0' }, 'VURA_DIST_TAG_VERSION must be an exact published version'],
    [{ VURA_DIST_TAG_VERSION: '0.12' }, 'VURA_DIST_TAG_VERSION must be an exact published version'],
    [{ NPM_DIST_TAG: 'v0.12' }, 'Refusing semver-looking npm dist-tag: v0.12'],
    [{ NPM_DIST_TAG: '0.12' }, 'Invalid npm dist-tag: 0.12'],
    [{ NPM_DIST_TAG: 'next; rm' }, 'Invalid npm dist-tag'],
  ])('refuses %o before any npm call', async (env, message) => {
    const f = await fixture();
    await expect(f.run(env)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(message) });
    expect(await f.calls()).toEqual([]);
  });
});

const workflow = (file) => readFile(join(root, '.github/workflows', file), 'utf8');

// The step (six-space `- ` item) whose lines include `marker`.
function step(source, marker) {
  const lines = source.split('\n');
  const at = lines.findIndex((line) => line.includes(marker));
  expect(at, `${marker} must stay in a step`).toBeGreaterThanOrEqual(0);
  let start = at;
  while (start > 0 && !/^ {6}- /.test(lines[start])) start--;
  let end = at + 1;
  while (end < lines.length && !/^ {6}- /.test(lines[end]) && !/^ {0,4}\S/.test(lines[end])) end++;
  return lines.slice(start, end).join('\n');
}

const DIST_TAG_INPUT = `
      dist_tag:
        description: npm dist-tag to publish under. Empty uses the NPM_DIST_TAG repository variable, else latest.
        required: false
        type: string
`;
const DIST_TAG_ENV = "NPM_DIST_TAG: ${{ inputs.dist_tag || vars.NPM_DIST_TAG || 'latest' }}";

describe('npm dist-tag in the workflows', () => {
  it('only publishes the prepared artifacts from a main dispatch in the protected environment', async () => {
    const source = await workflow('release.yml');
    expect(source).toContain(DIST_TAG_INPUT);
    const publisher = source.split('\n  publish:\n')[1].split('\n  registry:\n')[0];
    expect(step(publisher, 'node scripts/publish-packages.mjs --trusted')).toContain(DIST_TAG_ENV);
    expect(source.split(DIST_TAG_ENV)).toHaveLength(2);
    expect(publisher).toContain("github.event_name == 'workflow_dispatch'");
    expect(publisher).toContain("github.ref == 'refs/heads/main'");
    expect(publisher).toContain("github.repository == 'CelsianJs/vura'");
    expect(publisher).toContain('environment: npm-vura');
    expect(publisher).toContain('needs: prepare');
    expect(publisher).toContain('id-token: write');
    expect(source.match(/id-token: write/g)).toHaveLength(1);
    expect(publisher).toContain('needs.prepare.outputs.digest');
    expect(publisher).toContain('node scripts/assert-release-payload.mjs');
    expect(publisher).not.toMatch(/pnpm|npm install|registry-url/);
    expect(source).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN|run:.*\$\{\{/);
    expect(source).toContain('needs: [verify, selfhost-audit]');
    expect(source).toContain('node scripts/publish-packages.mjs --prepare');
    expect(source).toContain('pnpm release:check');
    expect(source).toContain('pnpm verify:registry');
  });

  it('keeps the old recovery entry point verification-only', async () => {
    const source = await workflow('publish-recovery.yml');
    expect(source).toContain('node scripts/assert-release-payload.mjs');
    expect(source).toContain('pnpm release:check');
    expect(source).not.toMatch(/id-token:|NODE_AUTH_TOKEN|NPM_TOKEN|publish-packages|npm publish|run:.*\$\{\{/);
  });

  it.each(['release.yml', 'publish-recovery.yml'])('%s pins every action to a full commit', async file => {
    const refs = [...(await workflow(file)).matchAll(/uses: (\S+)/g)];
    expect(refs.length).toBeGreaterThan(0);
    for (const [, ref] of refs) expect(ref).toMatch(/@[0-9a-f]{40}$/);
  });

  it('dist-tag.yml runs only on demand, passes its inputs through env, and never publishes', async () => {
    const source = await workflow('dist-tag.yml');
    expect(source).toMatch(/^on:\n {2}workflow_dispatch:\n/m);
    expect(source).not.toMatch(/^ {2}(push|pull_request|schedule|workflow_run):/m);
    expect(source).toContain(`
      version:
        description: Exact published version, without the leading v
        required: true
        type: string
      tag:
        description: npm dist-tag to point at that version
        required: false
        default: latest
        type: string
`);
    expect(source).toMatch(/^permissions:\n {2}contents: read\n\n/m);
    const move = step(source, 'run: node scripts/move-dist-tag.mjs');
    for (const line of [
      'NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}',
      'VURA_DIST_TAG_VERSION: ${{ inputs.version }}',
      'NPM_DIST_TAG: ${{ inputs.tag }}',
    ]) expect(move).toContain(`          ${line}\n`);
    expect(source.match(/^\s+(- )?run:/gm)).toHaveLength(1);
    expect(source).not.toMatch(/run:.*\$\{\{/);
    expect(source).not.toMatch(/npm publish|publish-packages/);
  });
});
