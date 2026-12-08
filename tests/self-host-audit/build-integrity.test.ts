import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, constants, gzipSync, gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { bootDevServer, bootServer, pageModules, scaffoldAndBuild } from './helpers.js';

let installed: Awaited<ReturnType<typeof scaffoldAndBuild>>;
const roots: string[] = [];

beforeAll(async () => { installed = await scaffoldAndBuild({ '@celsian/vura-adapter-vura': '*' }); }, 300_000);
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  if (installed) rmSync(installed.dir, { recursive: true, force: true });
});

function fixture(copyDependencies = false) {
  const root = mkdtempSync(join(tmpdir(), 'vura-build-integrity-'));
  roots.push(root);
  const dependencies = join(installed.dir, 'node_modules');
  const target = join(root, 'node_modules');
  if (copyDependencies) cpSync(dependencies, target, { recursive: true, verbatimSymlinks: true });
  else symlinkSync(dependencies, target, 'junction');
  writeFileSync(join(root, 'package.json'), '{ "type": "module" }');
  for (const dir of ['src/api', 'src/pages/nested', 'public']) mkdirSync(join(root, dir), { recursive: true });
  return root;
}

function build(root: string, status = 0, nodeArgs: string[] = [], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [...nodeArgs, installed.cliBin, 'build'], {
    cwd: root, encoding: 'utf8', timeout: 30_000, env: { ...process.env, ...env },
  });
  expect(result.status, result.error?.message ?? result.stdout + result.stderr).toBe(status);
  return result.stderr;
}

function snapshot(dir: string): Record<string, string> {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
  return Object.fromEntries(files.map(entry => {
    const path = join(entry.parentPath ?? entry.path, entry.name);
    return [path.slice(dir.length + 1), createHash('sha256').update(readFileSync(path)).digest('hex')];
  }));
}

const generationPage = (version: string) => `
  export const page = { mode: 'hybrid' };
  export default function Page() { return <p>${version}</p>; }
`;

it('keeps the previous packed Node build usable after a late syntax error and replaces it on retry', async () => {
  const root = fixture();
  const dist = join(root, 'dist');
  const page = join(root, 'src/pages/nested/feedback.tsx');
  const api = join(root, 'src/api/feedback.ts');
  const asset = join(root, 'public/old.txt');

  writeFileSync(page, generationPage('generation one'));
  writeFileSync(join(root, 'src/pages/keeper.tsx'), generationPage('keep this page'));
  const oldAsset = Buffer.from('old asset\n'.repeat(400));
  writeFileSync(asset, oldAsset);
  writeFileSync(api, 'export function GET() { return { unfinished: }; }');
  expect(build(root, 1)).toContain('src/api/feedback.ts');
  expect(existsSync(dist)).toBe(false);

  writeFileSync(api, 'export function GET() { return { version: 1 }; }');
  build(root);
  const before = snapshot(dist);
  const oldModule = [...pageModules(root, '/nested/feedback').keys()][0]!;
  const keeper = pageModules(root, '/keeper');
  expect(existsSync(join(dist, 'precompressed-public/br/old.txt'))).toBe(true);

  writeFileSync(page, generationPage('generation two'));
  writeFileSync(api, 'export function GET() { return { unfinished: }; }');
  rmSync(asset);
  expect(build(root, 1)).toContain('src/api/feedback.ts');
  expect(snapshot(dist)).toEqual(before);

  const server = await bootServer({ NODE_ENV: 'production', PORT: '0', HOST: '127.0.0.1' }, root);
  try {
    const staleBuildAsset = await readWire(server.url + '/old.txt', 'br');
    expect(staleBuildAsset.encoding).toBe('br');
    expect(staleBuildAsset.bytes).toEqual(readFileSync(join(dist, 'precompressed-public/br/old.txt')));
    expect(brotliDecompressSync(staleBuildAsset.bytes)).toEqual(oldAsset);
    const html = await (await fetch(server.url + '/nested/feedback')).text();
    expect(html).toContain('generation one');
    expect(html).toContain(oldModule);
    expect(await (await fetch(server.url + oldModule)).text()).toContain('generation one');
    expect(await (await fetch(server.url + '/api/feedback')).json()).toEqual({ version: 1 });
  } finally {
    await server.kill();
  }

  writeFileSync(api, 'export function GET() { return { version: 2 }; }');
  writeFileSync(asset, 'small replacement');
  build(root);
  const serverAfterRetry = await bootServer({ NODE_ENV: 'production', PORT: '0', HOST: '127.0.0.1' }, root);
  try {
    expect(await readWire(serverAfterRetry.url + '/old.txt', 'br')).toEqual({
      status: 200, encoding: undefined, bytes: Buffer.from('small replacement'),
    });
    const html = await (await fetch(serverAfterRetry.url + '/nested/feedback')).text();
    const nextModule = [...pageModules(root, '/nested/feedback').keys()][0]!;
    expect(html).toContain('generation two');
    expect(html).toContain(nextModule);
    expect(nextModule).not.toBe(oldModule);
    expect(await (await fetch(serverAfterRetry.url + nextModule)).text()).toContain('generation two');
    expect(await (await fetch(serverAfterRetry.url + '/api/feedback')).json()).toEqual({ version: 2 });
  } finally {
    await serverAfterRetry.kill();
  }
  expect(pageModules(root, '/keeper')).toEqual(keeper);
  expect(existsSync(join(dist, 'static', oldModule))).toBe(false);
  expect(existsSync(join(dist, 'precompressed-public/br/old.txt'))).toBe(false);

  rmSync(join(root, 'src/pages'), { recursive: true });
  build(root);
  expect(existsSync(join(dist, 'static'))).toBe(false);
  expect(readdirSync(root).filter(name => name.startsWith('.vura-build-'))).toEqual([]);
});

function readWire(url: string, acceptEncoding: string) {
  return new Promise<{ status?: number; encoding?: string; bytes: Buffer }>((resolve, reject) => {
    const request = get(url, { headers: { 'accept-encoding': acceptEncoding } }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({
        status: response.statusCode,
        encoding: response.headers['content-encoding'],
        bytes: Buffer.concat(chunks),
      }));
    });
    request.on('error', reject);
  });
}

it.each(['small', 'large', 'disabled'] as const)('preserves authored archives and independently serves the %s base asset', async (scenario) => {
  const root = fixture();
  const name = '/catalog/feed.json';
  const publicFile = join(root, 'public', name);
  mkdirSync(join(root, 'public/catalog'));
  const source = Buffer.from(JSON.stringify({ current: scenario === 'small' ? 'a' : 'current-data'.repeat(512) }));
  writeFileSync(publicFile, source);
  if (scenario === 'disabled') writeFileSync(join(root, 'vura.config.js'), 'export default { build: { precompress: false } };');
  const archived = Buffer.from('independently authored download');
  const archives = [
    { suffix: '.br', encoding: 'br', bytes: brotliCompressSync(archived), decode: brotliDecompressSync,
      generated: brotliCompressSync(source, { params: {
        [constants.BROTLI_PARAM_QUALITY]: 9,
        [constants.BROTLI_PARAM_LGWIN]: Math.min(16, Math.max(10, Math.ceil(Math.log2(source.length + 16)))),
        [constants.BROTLI_PARAM_SIZE_HINT]: source.length,
      } }) },
    { suffix: '.gz', encoding: 'gzip', bytes: gzipSync(archived), decode: gunzipSync,
      generated: gzipSync(source, { level: constants.Z_BEST_COMPRESSION }) },
  ];
  for (const archive of archives) writeFileSync(publicFile + archive.suffix, archive.bytes);

  build(root);
  const server = await bootServer({ NODE_ENV: 'production', PORT: '0', HOST: '127.0.0.1' }, root);
  try {
    expect(await readWire(server.url + name, 'identity')).toEqual({ status: 200, encoding: undefined, bytes: source });
    for (const archive of archives) {
      const path = name + archive.suffix;
      expect.soft(readFileSync(publicFile + archive.suffix)).toEqual(archive.bytes);
      const download = await readWire(server.url + path, 'br, gzip');
      expect.soft(download.status, path).toBe(200);
      expect.soft(download.encoding, path).toBeUndefined();
      expect.soft(download.bytes, path).toEqual(archive.bytes);
      if (download.status === 200) expect.soft(readFileSync(join(root, 'dist/public', path))).toEqual(archive.bytes);

      const negotiated = await readWire(server.url + name, archive.encoding);
      expect.soft(negotiated.status, archive.encoding).toBe(200);
      if (scenario === 'large') {
        expect.soft(negotiated.encoding).toBe(archive.encoding);
        expect.soft(negotiated.bytes).toEqual(archive.generated);
        if (negotiated.encoding === archive.encoding) expect.soft(archive.decode(negotiated.bytes)).toEqual(source);
      } else {
        expect.soft(negotiated.encoding).toBeUndefined();
        expect.soft(negotiated.bytes).toEqual(source);
      }
    }
    if (scenario === 'large') {
      const changed = Buffer.from('changed after publication');
      const distFile = join(root, 'dist/public', name);
      writeFileSync(distFile, changed);
      const future = new Date(Date.now() + 60_000);
      utimesSync(distFile, future, future);
      expect(await readWire(server.url + name, 'br, gzip')).toEqual({
        status: 200, encoding: undefined, bytes: changed,
      });
    }
  } finally {
    await server.kill();
  }

  if (scenario === 'disabled') {
    const dev = await bootDevServer({}, { dir: root, cliBin: installed.cliBin });
    try {
      expect(await readWire(dev.url + name, 'br, gzip')).toEqual({ status: 200, encoding: undefined, bytes: source });
    } finally {
      await dev.kill();
    }
  }
});

it('discards failed adapter output and retries under the configured root', () => {
  const project = fixture();
  const root = join(project, 'site');
  const dist = join(root, 'dist');
  mkdirSync(join(root, 'src/pages'), { recursive: true });
  writeFileSync(join(project, 'vura.config.js'), `
    import { readFile, writeFile } from 'node:fs/promises';
    import { join, relative } from 'node:path';
    export default { root: 'site', build: { splitting: true }, adapter: {
      name: 'fixture',
      async buildEnd({ projectRoot, outDir, serverEntry }) {
        const html = await readFile(join(outDir, 'static/index.html'), 'utf8');
        await writeFile(join(outDir, 'adapter.html'), html);
        if (relative(projectRoot, serverEntry) !== join(relative(projectRoot, outDir), 'server/entry.js')) throw new Error('bad adapter paths');
        if (html.includes('adapter rejects')) throw new Error('adapter rejected output');
      }
    } };
  `);
  const page = join(root, 'src/pages/index.tsx');
  writeFileSync(page, generationPage('adapter accepts'));
  build(project);
  const before = snapshot(dist);
  writeFileSync(page, generationPage('adapter rejects'));
  expect(build(project, 1)).toContain('adapter rejected output');
  expect(snapshot(dist)).toEqual(before);

  writeFileSync(page, generationPage('adapter retries'));
  build(project);
  const html = readFileSync(join(dist, 'static/index.html'), 'utf8');
  expect(html).toContain('adapter retries');
  expect(readFileSync(join(dist, 'adapter.html'), 'utf8')).toBe(html);
  expect([...pageModules(root, '/').values()].join('')).toContain('adapter retries');
  expect(readdirSync(root).filter(name => name.startsWith('.vura-build-'))).toEqual([]);
  expect(existsSync(join(project, 'dist'))).toBe(false);
});

it('restores the previous directory when the final rename fails', () => {
  const root = fixture();
  const dist = join(root, 'dist');
  const page = join(root, 'src/pages/index.tsx');
  writeFileSync(page, generationPage('before rename failure'));
  build(root);
  writeFileSync(join(dist, 'retained.txt'), 'user artifact');
  const before = snapshot(dist);

  const preload = join(root, 'fail-rename.cjs');
  writeFileSync(preload, `
    const fs = require('node:fs');
    const { basename, join } = require('node:path');
    const realRename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === join(process.cwd(), 'dist') &&
          (basename(from).startsWith('.vura-build-') || process.env.FAIL_RESTORE)) {
        throw Object.assign(new Error('simulated rename failure'), { code: 'EACCES' });
      }
      realRename(from, to);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  writeFileSync(page, generationPage('after rename failure'));
  expect(build(root, 1, ['--require', preload])).toContain('simulated rename failure');
  expect(snapshot(dist)).toEqual(before);

  const lock = join(root, '.vura-build-lock');
  const backup = join(lock, 'dist');
  expect(build(root, 1, ['--require', preload], { FAIL_RESTORE: '1' })).toContain(`Previous build is at ${backup}`);
  expect(existsSync(dist)).toBe(false);
  expect(snapshot(backup)).toEqual(before);
  expect(build(root, 1)).toContain('Cannot publish dist');
  renameSync(backup, dist);
  rmSync(lock, { recursive: true });
  expect(snapshot(dist)).toEqual(before);

  build(root);
  expect(readFileSync(join(dist, 'static/index.html'), 'utf8')).toContain('after rename failure');
  expect(readFileSync(join(dist, 'retained.txt'), 'utf8')).toBe('user artifact');
  expect(readdirSync(root).filter(name => name.startsWith('.vura-build-'))).toEqual([]);
});

it('packages staged SSR and dedicated routes with the packed managed adapter, cleans up, and publishes on retry', async () => {
  const root = fixture(true);
  const dist = join(root, 'dist');
  const page = join(root, 'src/pages/index.tsx');
  const tempRoot = join(root, 'tmp');
  mkdirSync(tempRoot);
  writeFileSync(join(root, 'vura.config.js'), `
    import { vuraAdapter } from '@celsian/vura-adapter-vura';
    export default {
      adapter: vuraAdapter({ apiUrl: 'http://127.0.0.1:1', token: 'fixture', projectId: 'fixture' }),
    };
  `);
  writeFileSync(join(root, 'src/api/status.ts'), `
    export const route = { compute: { class: 'dedicated' } };
    export function GET() { return { status: 'dedicated' }; }
  `);
  const preload = join(root, 'local-packaging.cjs');
  writeFileSync(preload, `
    const fs = require('node:fs');
    const fileSystem = require('node:fs/promises');
    const copy = fileSystem.copyFile;
    fileSystem.copyFile = (from, to, ...args) => {
      if (process.env.FAIL_PACKAGE && String(to).includes('vura-portable-context-')) {
        throw new Error('simulated local packaging failure');
      }
      return copy(from, to, ...args);
    };
    require('node:module').syncBuiltinESMExports();
    globalThis.fetch = async (url, init) => {
      switch (url) {
        case 'http://127.0.0.1:1/v1/projects/fixture/deployments':
          fs.writeFileSync('artifact.tar.gz', Buffer.from(await init.body.get('artifact').arrayBuffer()));
          return Response.json({ data: { id: 'local', url: 'http://127.0.0.1:1', status: 'building' } });
        case 'http://127.0.0.1:1/v1/deployments/local':
          return Response.json({ data: { status: 'ready' } });
        case 'http://127.0.0.1:1/v1/deployments/local/logs':
          return Response.json({ data: [] });
        default:
          throw new Error('unexpected local packaging request: ' + url);
      }
    };
  `);
  const nodeArgs = ['--require', preload];
  const env = { TMPDIR: tempRoot, TMP: tempRoot, TEMP: tempRoot };
  const writePage = (generation: string) => writeFileSync(page, `
    export const page = { mode: 'server' };
    export default () => <p>${generation}</p>;
  `);

  writePage('managed first generation');
  build(root, 0, nodeArgs, env);
  const before = snapshot(dist);
  const artifact = join(root, 'artifact.tar.gz');
  const uploaded = createHash('sha256').update(readFileSync(artifact)).digest('hex');

  writePage('managed next generation');
  expect(build(root, 1, nodeArgs, { ...env, FAIL_PACKAGE: '1' })).toContain('simulated local packaging failure');
  expect(snapshot(dist)).toEqual(before);
  expect(createHash('sha256').update(readFileSync(artifact)).digest('hex')).toBe(uploaded);
  expect(readdirSync(tempRoot)).toEqual([]);
  expect(readdirSync(root).filter(name => name.startsWith('.vura-build-'))).toEqual([]);

  build(root, 0, nodeArgs, env);
  const entries = execFileSync('tar', ['-tzf', artifact], { encoding: 'utf8' }).split('\n');
  expect(entries).toContain('dist/server/entry.js');
  expect(entries).toContain('dist/manifest.json');
  expect(entries).toContain('node_modules/what-framework/package.json');
  expect(entries.some(name => name.startsWith('.vura-build-'))).toBe(false);
  expect(readdirSync(tempRoot)).toEqual([]);
  expect(readdirSync(root).filter(name => name.startsWith('.vura-build-'))).toEqual([]);

  const unpacked = join(root, 'unpacked');
  mkdirSync(unpacked);
  execFileSync('tar', ['-xzf', artifact, '-C', unpacked]);
  for (const path of ['dist/manifest.json', 'dist/server/entry.js', 'dist/server/pages/index.js']) {
    expect(readFileSync(join(unpacked, path))).toEqual(readFileSync(join(root, path)));
  }
  const server = await bootServer({ NODE_ENV: 'production', PORT: '0', HOST: '127.0.0.1' }, unpacked);
  try {
    const response = await fetch(server.url);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('managed next generation');
    expect(await (await fetch(server.url + '/api/status')).json()).toEqual({ status: 'dedicated' });
  } finally {
    await server.kill();
  }
}, 120_000);
