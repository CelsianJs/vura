/**
 * An API route that exports OPTIONS answers its own preflight in `vura dev`,
 * as on the Node server. Dev used to answer every OPTIONS request with an
 * empty 204 before any route ran.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildManifest } from '@celsian/vura-core';
import { startStandaloneServer } from '../src/commands/dev.js';

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ type: 'module' }) + '\n',
  'src/api/cors.ts': [
    'export function OPTIONS(_req, reply) {',
    "  reply.header('access-control-allow-origin', 'https://app.example');",
    "  reply.header('access-control-allow-methods', 'GET, PUT');",
    "  return reply.status(204).send('');",
    '}',
    'export function GET() { return { ok: true }; }',
    '',
  ].join('\n'),
  'src/api/plain.ts': 'export function GET() { return { ok: true }; }\n',
};

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'vura-dev-options-'));
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(fileURLToPath(new URL('../node_modules/what-framework', import.meta.url)), join(root, 'node_modules/what-framework'), 'junction');
  for (const [file, content] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
});
afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

describe('OPTIONS in vura dev', () => {
  it("runs the route's own OPTIONS export", async () => {
    const dev = await startStandaloneServer(await buildManifest(root), { port: 0, host: '127.0.0.1', projectRoot: root });
    try {
      const res = await fetch(`http://127.0.0.1:${dev.port}/api/cors`, { method: 'OPTIONS' });
      await res.arrayBuffer();
      expect(res.status).toBe(204);
      expect(res.headers.get('access-control-allow-origin')).toBe('https://app.example');
      expect(res.headers.get('access-control-allow-methods')).toBe('GET, PUT');
    } finally {
      await dev.close();
    }
  });

  it('answers OPTIONS on a route without that export with 405 and Allow, as the Node server does', async () => {
    const dev = await startStandaloneServer(await buildManifest(root), { port: 0, host: '127.0.0.1', projectRoot: root });
    try {
      const res = await fetch(`http://127.0.0.1:${dev.port}/api/plain`, { method: 'OPTIONS' });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('GET, HEAD');
      expect(await res.json()).toEqual({ error: 'Method Not Allowed', statusCode: 405, code: 'METHOD_NOT_ALLOWED' });
    } finally {
      await dev.close();
    }
  });
});
