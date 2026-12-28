import { build } from 'esbuild';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

// A relative path in the database's URL counts from the schema's folder. The
// client knows it by a path from its own folder, npm's or pnpm's. From the
// bundle's folder that path ends at the database of an app above.
it.each([
  ['../../../prisma', 'prisma'], ['../../../../../../prisma', 'prisma'], ['../../../packages/db/prisma', 'packages/db/prisma'], ['../../..', ''], ['..\\..\\prisma', 'prisma'],
])('Prisma\'s runtime looks for the schema folder %s in the working directory', async (relativePath, found) => {
  const at = join(dir, `schema-${relativePath.length}`);
  mkdirSync(join(at, 'runtime'), { recursive: true });
  writeFileSync(join(at, 'runtime/library.d.ts'), '');
  // As Prisma 4.10 to 6.19 write it: library.js for prisma-client-js, library.mjs for prisma-client.
  writeFileSync(join(at, 'runtime/library.js'), 'var Fr={default:require("path")};exports.read=e=>{let p=Fr.default.resolve(e.dirname,e.relativePath);return p}');
  writeFileSync(join(at, 'runtime/library.mjs'), 'import Po from"node:path";export const read=e=>{let p=Po.resolve(e.dirname,e.relativePath);return p}');
  const config = `{ dirname: import.meta.dirname, relativePath: ${JSON.stringify(relativePath)} }`;
  writeFileSync(join(at, 'client.mjs'), `import js from './runtime/library.js'; import { read } from './runtime/library.mjs'; export default [js.read(${config}), read(${config})];`);
  const outfile = join(at, 'out.mjs');
  await build({ entryPoints: [join(at, 'client.mjs')], outfile, bundle: true, platform: 'node', format: 'esm', banner: { js: NODE_REQUIRE_BANNER }, plugins: [nodeBuiltinsPlugin()] });
  expect((await import(pathToFileURL(outfile).href)).default).toEqual([resolve(found), resolve(found)]);
});
