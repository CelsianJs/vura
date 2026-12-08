import { createConnection } from 'node:net';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { buildManifest } from '@celsian/vura-core';
import { startStandaloneServer } from '../src/commands/dev.js';
import { startAdminServer } from '../src/commands/admin.js';

function sendRawHttp(port: number, rawRequest: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest);
    });
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('error', reject);
    socket.on('end', () => {
      const [head = '', body = ''] = data.split('\r\n\r\n');
      const statusMatch = /^HTTP\/1\.\d (\d{3})/.exec(head);
      resolve({ status: statusMatch ? Number(statusMatch[1]) : 0, body });
    });
  });
}

const projectRoot = mkdtempSync(join(tmpdir(), 'vura-cli-security-'));
mkdirSync(join(projectRoot, 'src/api'), { recursive: true });
mkdirSync(join(projectRoot, 'src/pages'), { recursive: true });
mkdirSync(join(projectRoot, 'node_modules'), { recursive: true });
symlinkSync(
  fileURLToPath(new URL('../node_modules/what-framework', import.meta.url)),
  join(projectRoot, 'node_modules/what-framework'),
  'junction',
);
writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({ name: 'cli-sec-test', type: 'module' }));
writeFileSync(join(projectRoot, 'src/api/ping.ts'), 'export function GET() { return { ok: true }; }\n');

afterAll(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

describe('vura dev security hardening', () => {
  let closeDev: (() => Promise<void>) | undefined;
  const origCors = process.env.VURA_CORS_ORIGIN;

  afterEach(async () => {
    await closeDev?.();
    closeDev = undefined;
    if (origCors === undefined) delete process.env.VURA_CORS_ORIGIN;
    else process.env.VURA_CORS_ORIGIN = origCors;
  });

  it('rejects protocol-relative URLs and malformed Host headers with 400 and uses exact /__tasks prefix', async () => {
    const manifest = await buildManifest(projectRoot);
    const handle = await startStandaloneServer(manifest, { port: 0, host: '127.0.0.1', projectRoot });
    closeDev = handle.close;

    const protoRel = await sendRawHttp(
      handle.port,
      `GET //evil.com/__health HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(protoRel.status).toBe(400);

    const badHost = await sendRawHttp(
      handle.port,
      'GET /__health HTTP/1.1\r\nHost: evil.com/bad\r\nConnection: close\r\n\r\n',
    );
    expect(badHost.status).toBe(400);

    // /__tasks-other must not be treated as /__tasks admin endpoint
    const nonTasks = await fetch(`http://127.0.0.1:${handle.port}/__tasks-other`);
    expect(nonTasks.status).toBe(404);

    // Server remains healthy after bad requests
    const health = await fetch(`http://127.0.0.1:${handle.port}/__health`);
    expect(health.status).toBe(200);
  });

  it('honors VURA_CORS_ORIGIN in standalone dev', async () => {
    process.env.VURA_CORS_ORIGIN = 'https://app.example.test';
    const manifest = await buildManifest(projectRoot);
    const handle = await startStandaloneServer(manifest, { port: 0, host: '127.0.0.1', projectRoot });
    closeDev = handle.close;

    const res = await fetch(`http://127.0.0.1:${handle.port}/__health`);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://app.example.test');
  });
});

describe('vura admin security hardening', () => {
  let closeAdmin: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await closeAdmin?.();
    closeAdmin = undefined;
  });

  it('rejects protocol-relative URLs and malformed Host headers with 400, and accepts X-Vura-Admin-Token', async () => {
    const admin = await startAdminServer({ port: 0, host: '127.0.0.1', projectRoot });
    closeAdmin = admin.close;

    const protoRel = await sendRawHttp(
      admin.port,
      `GET //evil.com/__admin/api/project HTTP/1.1\r\nHost: 127.0.0.1:${admin.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(protoRel.status).toBe(400);

    const badHost = await sendRawHttp(
      admin.port,
      'GET /__admin/api/project HTTP/1.1\r\nHost: evil.com/bad\r\nConnection: close\r\n\r\n',
    );
    expect(badHost.status).toBe(400);

    const vuraTokenRes = await fetch(`http://127.0.0.1:${admin.port}/__admin/api/project`, {
      headers: { 'X-Vura-Admin-Token': admin.token },
    });
    expect(vuraTokenRes.status).toBe(200);

    const badTokenRes = await fetch(`http://127.0.0.1:${admin.port}/__admin/api/project`, {
      headers: { 'X-Vura-Admin-Token': 'short-wrong' },
    });
    expect(badTokenRes.status).toBe(403);
  });
});
