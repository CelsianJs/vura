import { build } from 'esbuild';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
// client knows it by a path from its own folder. From the bundle's folder that
// path ends at the database of an app above, and so does a guess from the
// folder the server starts in, which here is not the project.
it.each([
  ['npm', 'node_modules/@prisma/client', '../../../prisma', 'prisma', 'prisma'],
  ['pnpm', 'node_modules/.pnpm/a@1/node_modules/@prisma/client', '../../../../../../prisma', 'prisma', 'prisma'],
  ['a schema in the project folder', 'node_modules/@prisma/client', '../../..', '', ''],
  ['a client below its schema', 'prisma/generated/client', '../..', 'prisma', 'prisma'],
  ['a schema and its client below src', 'src/db/client', '..', 'src/db', 'src/db'],
  ['a monorepo', '../../node_modules/@prisma/client', '../../../packages/db/prisma', '../../packages/db/prisma', 'server'],
])('Prisma\'s runtime finds the schema\'s folder: %s', async (name, client, relativePath, found, moved) => {
  const root = join(realpathSync(dir), name), project = join(root, 'apps/web'), at = join(project, client);
  for (const folder of [project, join(at, 'runtime'), join(at, 'internal')]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(at, 'runtime/library.d.ts'), '');
  // As Prisma 4.10 to 6.19 write it: library.js for prisma-client-js, library.mjs for prisma-client, which lies elsewhere.
  writeFileSync(join(at, 'runtime/library.js'), 'var Fr={default:require("path")};exports.read=e=>{let p=Fr.default.resolve(e.dirname,e.relativePath);return p}');
  writeFileSync(join(project, 'index.ts'), `import js from '${join(at, 'index.js')}'; import ts from '${join(at, 'internal/class.ts')}'; export default [js, ts];`);
  writeFileSync(join(at, 'index.js'), `module.exports = require('./runtime/library.js').read({ dirname: __dirname, relativePath: ${JSON.stringify(relativePath)} });`);
  const shared = join(root, 'elsewhere/runtime');
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, 'library.d.ts'), '');
  writeFileSync(join(shared, 'library.mjs'), 'import Po from"node:path";export const read=e=>{let p=Po.resolve(e.dirname,e.relativePath);return p}');
  writeFileSync(join(at, 'internal/class.ts'), `import { read } from '${join(shared, 'library.mjs')}'; const config: object = {\n  "relativePath": ${JSON.stringify(relativePath)}\n}; export default read(config);`);
  const outfile = join(project, 'dist/server/out.mjs');
  await build({ entryPoints: [join(project, 'index.ts')], absWorkingDir: project, outfile, bundle: true, platform: 'node', format: 'esm', banner: { js: NODE_REQUIRE_BANNER }, define: { __dirname: '""' }, plugins: [nodeBuiltinsPlugin()] });
  const read = async (file: string) => (await import(pathToFileURL(file).href)).default;
  expect(await read(outfile)).toEqual([resolve(project, found), resolve(project, found)]);
  // `dist` alone, outside its repository: never the database of an app beside it.
  const alone = join(root, 'moved/apps/web');
  cpSync(join(project, 'dist'), alone, { recursive: true });
  expect(await read(join(alone, 'server/out.mjs'))).toEqual([resolve(alone, moved), resolve(alone, moved)]);
});
