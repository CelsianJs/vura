/**
 * A real Prisma app: installed, generated, built and started. Prisma's client
 * is CommonJS that reads `__dirname` as it loads, in version 5 through `eval`,
 * and looks for its query engine on the disk. Only a real install has all that.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { bootDevServer, bootServer } from './helpers.js';

const LINK_LOCAL = resolve(dirname(fileURLToPath(import.meta.url)), '../../scripts/link-local-packages.mjs');
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

const USE = `import { Prisma, PrismaClient } from '@prisma/client';
const db = new PrismaClient();
export async function visitors() {
  const { id } = await db.visitor.create({ data: {} });
  return { model: Prisma.ModelName.Visitor, found: (await db.visitor.findUnique({ where: { id } }))?.id === id };
}
`;
const FILES: Record<string, string> = {
  'prisma/schema.prisma': `generator client {
  provider = "prisma-client-js"
}
datasource db {
  provider = "sqlite"
  url      = env("DATABASE_URL")
}
model Visitor {
  id Int @id @default(autoincrement())
}
`,
  'src/lib/db.ts': USE,
  'src/api/visitors.ts': `import { visitors } from '../lib/db';
export async function GET(_req, reply) { return reply.json(await visitors()); }
`,
  'src/pages/visitors.tsx': `import { useLoaderData } from '@celsian/vura-core';
import { visitors } from '../lib/db';
export const page = { mode: 'server' };
export async function loader() { return visitors(); }
export default function Visitors() { return <main>{useLoaderData().found ? 'FOUND' : 'LOST'}</main>; }
`,
  // Rendered while `vura build` runs, from a bundle of its own. vitest gives that one __dirname, so only this test sees it.
  'src/pages/still.tsx': `import { Prisma } from '@prisma/client';
export const page = { mode: 'static' };
export default function Still() { return <main>MODEL:{Prisma.ModelName.Visitor}</main>; }
`,
};

function scaffold(prisma: string, files: Record<string, string>): { dir: string; cliBin: string; env: Record<string, string>; built: string } {
  const root = mkdtempSync(join(tmpdir(), 'vura-prisma-'));
  roots.push(root);
  const dir = join(root, 'app');
  const env = { DATABASE_URL: `file:${join(dir, 'test.db')}` };
  const run = (command: string, args: string[]) => {
    const result = spawnSync(command, args, { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env, NODE_ENV: 'development' } });
    expect(result.status, `${command} ${args.join(' ')}\n${result.stdout}\n${result.stderr}`).toBe(0);
    return result.stdout + result.stderr;
  };
  const dependencies = { '@celsian/vura-core': '*', '@celsian/vura-cli': '*', ws: '^8.23.1', '@prisma/client': prisma, prisma };
  for (const [file, content] of Object.entries({ 'package.json': JSON.stringify({ name: 'app', private: true, type: 'module', dependencies }), '.env': 'DATABASE_URL="file:../test.db"\n', '../.env': `DATABASE_URL="file:${join(root, 'other.db')}"\n`, ...files })) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  run(process.execPath, [LINK_LOCAL, dir]);
  run('npm', ['install', '--prefer-offline', '--no-audit', '--no-fund']);
  run(join(dir, 'node_modules/.bin/prisma'), ['db', 'push']);
  const cliBin = join(dir, 'node_modules/.bin/vura');
  return { dir, cliBin, env, built: run(process.execPath, [cliBin, 'build']) };
}

describe.each(['5.22.0', '6.19.3'])('an app with Prisma %s', (prisma) => {
  it('answers from the database after vura build, and in vura dev', async () => {
    const app = scaffold(prisma, FILES);
    // Neither names a compute class: a Worker cannot run Prisma's client, so both go to the hot server.
    expect(app.built).toMatch(/\/api\/visitors needs (?:@prisma\/client\/runtime\/library\.js|\.\/query_engine_bg\.wasm) /);
    expect(app.built).toContain('src/pages/visitors.tsx stays on the hot server');
    expect(readFileSync(join(app.dir, 'dist/static/still/index.html'), 'utf8')).toContain('MODEL:Visitor');
    // An image made from dist has no generated client, so the server has to find its engine in dist.
    const client = join(app.dir, 'node_modules/.prisma');
    const away = join(app.dir, 'away');
    for (const [from, to, boot] of [[client, away, () => bootServer(app.env, app.dir)], [away, client, () => bootDevServer(app.env, app)]] as const) {
      renameSync(from, to);
      const server = await boot();
      try {
        const api = await fetch(`${server.url}/api/visitors`);
        expect([api.status, await api.text()], server.stdout()).toEqual([200, '{"model":"Visitor","found":true}']);
        expect(await (await fetch(`${server.url}/visitors`)).text()).toContain('FOUND');
      } finally {
        await server.kill();
      }
    }
    // Without the variable set, the project's own .env counts, as it does for a client that is not bundled.
    // Its relative path starts at the schema's folder, as `prisma db push` has it.
    // The one in the folder above, of another app, never does.
    for (const found of [true, false]) {
      if (!found) rmSync(join(app.dir, '.env'));
      const server = await bootServer({}, app.dir);
      try {
        const api = await fetch(`${server.url}/api/visitors`);
        expect(api.status, server.stdout()).toBe(found ? 200 : 500);
        if (!found) expect(server.stdout()).toContain('Environment variable not found: DATABASE_URL');
      } finally {
        await server.kill();
      }
    }
  }, 240_000);
});
