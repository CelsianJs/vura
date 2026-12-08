#!/usr/bin/env node
import { mkdtemp, rm, readFile, writeFile, unlink } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { publishPackages } from './package-list.mjs';

const root = process.cwd();

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { cwd: opts.cwd ?? root, env: opts.env, encoding: 'utf8', stdio: opts.stdio ?? 'pipe' });
  if (res.status !== 0) {
    const details = [res.stdout, res.stderr].filter(Boolean).join('\n');
    throw new Error(`${cmd} ${args.join(' ')} failed with ${res.status}\n${details}`);
  }
  return res;
}

const cliBins = ['vura'];
const smokeCliCommands = ['vura', 'create-vura'];

function installedBinPath(cwd, bin) {
  return join(cwd, 'node_modules', '.bin', bin);
}

function assertInstalledBins(cwd) {
  for (const bin of [...cliBins, 'create-vura']) {
    const binPath = installedBinPath(cwd, bin);
    if (!existsSync(binPath)) {
      throw new Error(`Expected installed CLI bin at ${binPath}`);
    }
    realpathSync(binPath);
  }
}

function assertHelpOutput(bin, res) {
  const output = `${res.stdout}
${res.stderr}`;
  if (!output.includes('Usage:') && !output.includes('Commands:')) {
    throw new Error(`${bin} --help did not print expected help text; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`);
  }
}

function runInstalledBinHelp(cwd, bin) {
  // Execute the installed JS entrypoint directly instead of routing through
  // npx/npm exec. The legacy `then` bin is a shell reserved word, so this
  // keeps smoke checks independent of shell command parsing.
  return run(process.execPath, [realpathSync(installedBinPath(cwd, bin)), '--help'], { cwd });
}

function assertHelpCommands(cwd) {
  for (const bin of smokeCliCommands) {
    assertHelpOutput(bin, runInstalledBinHelp(cwd, bin));
    const ver = run(process.execPath, [realpathSync(installedBinPath(cwd, bin)), '--version'], { cwd });
    if (!/\bv\d+\.\d+\.\d+/.test(ver.stdout)) {
      throw new Error(`${bin} --version did not print a semantic version; stdout=${JSON.stringify(ver.stdout)}`);
    }
  }
}

function pnpmPack(pkg, outDir) {
  const res = run('pnpm', ['pack', '--pack-destination', outDir], { cwd: join(root, pkg) });
  const file = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
  if (!file) throw new Error(`pnpm pack did not report a tarball for ${pkg}`);
  return isAbsolute(file) ? file : join(outDir, file);
}

async function findFreePort() {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitForText(url, text, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      const body = await res.text();
      if (res.ok && body.includes(text)) return { headers: res.headers, body };
      lastError = new Error(`${url} returned ${res.status} without ${text}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw lastError ?? new Error(`${url} did not become ready`);
}

// Like waitForText, but for content whose exact form is not knowable up front
// (a content-fingerprinted asset URL). Returns the first match.
async function waitForMatch(url, pattern, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      const body = await res.text();
      if (res.ok) {
        const match = body.match(pattern);
        if (match) return match[0];
      }
      lastError = new Error(`${url} returned ${res.status} without anything matching ${pattern}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw lastError ?? new Error(`${url} did not become ready`);
}

async function rewriteScaffoldDeps(scaffoldDir, tarballsByName) {
  const packageJsonPath = join(scaffoldDir, 'package.json');
  const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf8'));
  for (const [name, tarball] of tarballsByName) {
    if (packageJson.dependencies?.[name]) {
      packageJson.dependencies[name] = `file:${tarball}`;
    }
  }
  // Core now consumes the fallback compiler's static parser. Add its local
  // tarball explicitly so this unpublished canary cannot fall back to the
  // registry package that shares the current version number.
  if (packageJson.dependencies?.['@celsian/vura-core']) {
    for (const name of ['@celsian/vura-compiler', '@celsian/vura-contract']) {
      const tarball = tarballsByName.get(name);
      if (tarball) packageJson.dependencies[name] = `file:${tarball}`;
    }
  }
  await writeFile(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`);
}

async function assertScaffoldBuildAndBoot(scaffoldDir) {
  run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: scaffoldDir, stdio: 'pipe' });
  const vura = realpathSync(installedBinPath(scaffoldDir, 'vura'));
  const config = join(scaffoldDir, 'vura.config.ts');
  await unlink(join(scaffoldDir, 'vura.config.js'));
  await writeFile(config, 'const limit: number = -1; export default { api: { bodyLimit: limit } };\n');
  for (const command of ['build', 'dev', 'admin', 'manifest']) {
    const result = spawnSync(process.execPath, [vura, command], {
      cwd: scaffoldDir, encoding: 'utf8', timeout: 10_000,
    });
    if (result.status !== 1 || !result.stderr.includes('vura.config.ts api.bodyLimit')) {
      throw new Error(`packed vura ${command} accepted an invalid TypeScript config: ${result.stdout}\n${result.stderr}`);
    }
  }

  await writeFile(config, `
import { defineConfig } from '@celsian/vura-core/config';

const framePolicy: string = 'DENY';
export default defineConfig({ security: { headers: { 'x-frame-options': framePolicy } } });
`);
  run('npm', ['run', 'build'], { cwd: scaffoldDir, stdio: 'pipe' });

  const port = await findFreePort();
  const base = `http://127.0.0.1:${port}`;
  await withScaffoldServer(scaffoldDir, ['dist/server/entry.js'], { NODE_ENV: 'production', PORT: String(port) }, async () => {
    await assertScaffoldHeader(base);
    await waitForText(`${base}/about`, 'This project was scaffolded');
    await waitForText(`${base}/api/hello`, 'Hello from Vura');
    // Follow the content-fingerprinted bundle URL printed in the client
    // page's shell and check it actually boots the page.
    const bundleUrl = await waitForMatch(
      `${base}/dashboard`,
      /\/_then\/pages\/dashboard(?:\.[0-9a-f]+)?\.js/,
    );
    await waitForText(`${base}${bundleUrl}`, 'mount(');
  });

  await withScaffoldServer(scaffoldDir, [vura, 'dev', '--port', String(port)], {}, async () => {
    await assertScaffoldHeader(base);
  });

  await writeFile(config, `
const name: string = 'config-smoke';
export default { adapter: { name, async buildEnd() {} } };
`);
  await withScaffoldServer(scaffoldDir, [vura, 'admin', '--port', String(port)], {}, async () => {
    const page = await waitForText(`${base}/admin`, 'const ADMIN_TOKEN');
    const token = /const ADMIN_TOKEN = '([^']+)'/.exec(page.body)?.[1];
    const response = await fetch(`${base}/__admin/api/project`, { headers: { 'X-Then-Admin-Token': token ?? '' } });
    if (!response.ok || (await response.json()).adapter !== 'config-smoke') {
      throw new Error('vura admin did not report the adapter from vura.config.ts');
    }
  });
}

async function assertScaffoldHeader(base) {
  const home = await waitForText(`${base}/`, 'Welcome to Vura');
  if (home.headers.get('x-frame-options') !== 'DENY') {
    throw new Error('response did not use the security header from vura.config.ts');
  }
}

async function withScaffoldServer(cwd, args, env, check) {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'close');
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });
  try {
    await check();
  } catch (err) {
    throw new Error(`scaffold server smoke failed: ${err instanceof Error ? err.message : String(err)}\n${output}`);
  } finally {
    child.kill('SIGTERM');
    await exited;
  }
}

function assertManagedDeployAdapterLoads(scaffoldDir) {
  const vuraBin = realpathSync(installedBinPath(scaffoldDir, 'vura'));
  const result = spawnSync(process.execPath, [
    vuraBin,
    'deploy',
    '--token', 'tarball-smoke-token',
    '--project-id', 'tarball-smoke-project',
    '--api-url', 'http://127.0.0.1:1',
  ], { cwd: scaffoldDir, encoding: 'utf8' });
  const output = `${result.stdout}\n${result.stderr}`;

  // The intentionally unreachable API is after the dynamic adapter import.
  // Reaching the network failure therefore proves the packed CLI resolved and
  // invoked the adapter from the generated app without a follow-up install.
  if (!output.includes('Deployment failed:')) {
    throw new Error(`packed vura deploy did not invoke the managed adapter; output=${JSON.stringify(output)}`);
  }
  if (output.includes('deploy support is not installed') || output.includes('npm install @celsian/vura-adapter-vura')) {
    throw new Error(`packed vura deploy could not resolve its managed adapter; output=${JSON.stringify(output)}`);
  }
}

const tmp = await mkdtemp(join(tmpdir(), 'vura-publish-verify-'));
try {
  // A full-stack install can hide accidental dependencies. Verify the shared
  // contract alone before installing the other runtime/build packages.
  run(process.execPath, ['scripts/verify-contract-package.mjs'], { stdio: 'inherit' });
  const tarballs = [];
  const tarballsByName = new Map();
  for (const pkg of publishPackages) {
    const packageJson = JSON.parse(await readFile(join(root, pkg, 'package.json'), 'utf8'));
    if (packageJson.private) continue;
    const tarball = pnpmPack(pkg, tmp);
    const packed = run('tar', ['-xOf', tarball, 'package/package.json']).stdout;
    if (packed.includes('workspace:')) {
      throw new Error(`${packageJson.name} packed package.json still contains workspace: references`);
    }
    tarballs.push(tarball);
    tarballsByName.set(packageJson.name, tarball);
  }

  const smoke = join(tmp, 'smoke');
  run('mkdir', ['-p', smoke]);
  await readFile(join(root, 'package.json'), 'utf8');
  run('npm', ['init', '-y'], { cwd: smoke });
  run('npm', ['install', '--ignore-scripts', ...tarballs], { cwd: smoke, stdio: 'pipe' });

  assertInstalledBins(smoke);
  assertHelpCommands(smoke);
  run(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--maxWorkers=1', 'packages/cli/test/config-loader.test.ts'], {
    env: { ...process.env, VURA_TEST_CLI_BIN: realpathSync(installedBinPath(smoke, 'vura')) },
    stdio: 'inherit',
  });

  const check = `
    import('@celsian/vura-contract').then(() => import('@celsian/vura-core')).then(() => import('@celsian/vura-compiler')).then(() => import('@celsian/vura-cli')).then(() => import('@celsian/vura-adapter-cloudflare')).then(() => import('@celsian/vura-adapter-lambda')).then(() => import('@celsian/vura-adapter-vura')).then(() => import('@celsian/vura-vite-plugin')).then(() => console.log('VURA_PUBLISH_VERIFY_OK'));
  `;
  const node = run(process.execPath, ['--input-type=module', '-e', check], { cwd: smoke });
  if (!node.stdout.includes('VURA_PUBLISH_VERIFY_OK')) throw new Error('publish smoke import did not complete');
  const cliPkg = JSON.parse(await readFile(join(smoke, 'node_modules/@celsian/vura-cli/package.json'), 'utf8'));
  if (!cliPkg.types || !cliPkg.exports?.['.']?.types || !existsSync(join(smoke, 'node_modules/@celsian/vura-cli', cliPkg.types))) {
    throw new Error('@celsian/vura-cli packed package is missing exported TypeScript declaration files');
  }

  // create-vura scaffold smoke: validates the user-facing create command can run
  // from packed artifacts and emits package dependencies matching this release.

  const createThenBin = realpathSync(join(smoke, 'node_modules/create-vura/dist/index.js'));
  const scaffold = run(process.execPath, [createThenBin, 'smoke-app', '--dry-run'], { cwd: smoke });
  if (!scaffold.stdout.includes('package.json')) {
    throw new Error(`create-vura scaffold smoke did not list generated package.json; stdout=${JSON.stringify(scaffold.stdout)} stderr=${JSON.stringify(scaffold.stderr)}`);
  }

  const { getFiles } = await import(join(smoke, 'node_modules/create-vura/dist/index.js'));
  const scaffoldPackage = JSON.parse(getFiles('smoke-app')['package.json']);
  const scaffoldPackageDirs = new Map([
    ['@celsian/vura-core', 'packages/core'],
    ['@celsian/vura-cli', 'packages/cli'],
    ['@celsian/vura-adapter-vura', 'packages/adapter-vura'],
  ]);
  for (const [name, packageDir] of scaffoldPackageDirs) {
    const expectedVersion = JSON.parse(await readFile(join(root, packageDir, 'package.json'), 'utf8')).version;
    if (scaffoldPackage.dependencies[name] !== expectedVersion) {
      throw new Error(`create-vura scaffold dependency ${name}=${scaffoldPackage.dependencies[name]} does not match package version ${expectedVersion}`);
    }
  }

  const rootPackage = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const expectedWhatFramework = rootPackage.dependencies?.['what-framework'];
  if (scaffoldPackage.dependencies['what-framework'] !== expectedWhatFramework) {
    throw new Error(`create-vura scaffold dependency what-framework=${scaffoldPackage.dependencies['what-framework']} does not match root dependency ${expectedWhatFramework}`);
  }

  // Isolate the generated app from the import-smoke install. In dev the
  // resolver may otherwise load a second copy of What from the parent.
  run(process.execPath, [createThenBin, 'smoke-app', '--no-install'], { cwd: tmp });
  const scaffoldDir = join(tmp, 'smoke-app');
  await rewriteScaffoldDeps(scaffoldDir, tarballsByName);
  await assertScaffoldBuildAndBoot(scaffoldDir);
  assertManagedDeployAdapterLoads(scaffoldDir);

  if (existsSync(join(root, 'packages/compiler-native/package.json'))) {
    const nativeJson = JSON.parse(await readFile(join(root, 'packages/compiler-native/package.json'), 'utf8'));
    if (!nativeJson.private) throw new Error('@celsian/vura-compiler-native must remain private until native artifacts exist');
  }
  console.log(`OK: verified ${tarballs.length} tarball(s); no workspace refs; installed CLI bins/direct help; clean npm install/import, generated app TypeScript config, production/dev/admin, and local deploy adapter smoke passed`);
} finally {
  await rm(tmp, { recursive: true, force: true });
}
