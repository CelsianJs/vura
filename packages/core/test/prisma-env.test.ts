import { build } from 'esbuild';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, expect, it } from 'vitest';
import { NODE_REQUIRE_BANNER, nodeBuiltinsPlugin } from '../src/node-builtins.js';

const dir = mkdtempSync(join(tmpdir(), 'vura-prisma-env-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// The generated client hands its runtime two paths to a `.env`, which from a
// bundle's folder end at another app's.
it.each([
  ['as Prisma 4.10 to 6.19 write it', 'function r({rootEnvPath:e,schemaEnvPath:t},n={}){return[e,t]}exports.read=e=>r(e)', ['.env', undefined]],
  ['written any other way', 'exports.read=e=>{let{schemaEnvPath:t}=e;return[e.rootEnvPath,t]}', [undefined, undefined]],
])('Prisma\'s runtime, %s, reads no .env outside the working directory', async (name, runtime, read) => {
  const at = join(dir, String(name.length));
  mkdirSync(join(at, 'runtime'), { recursive: true });
  writeFileSync(join(at, 'runtime/library.d.ts'), '');
  writeFileSync(join(at, 'runtime/library.js'), runtime);
  writeFileSync(join(at, 'client.js'), "module.exports = require('./runtime/library.js').read({ rootEnvPath: '/above/.env', schemaEnvPath: '/above/.env' });");
  const outfile = join(at, 'out.mjs');
  await build({ entryPoints: [join(at, 'client.js')], outfile, bundle: true, platform: 'node', format: 'esm', banner: { js: NODE_REQUIRE_BANNER }, plugins: [nodeBuiltinsPlugin()] });
  expect((await import(pathToFileURL(outfile).href)).default).toEqual(read);
});
