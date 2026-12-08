import { createConnection } from 'node:net';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type ViteDevServer } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { vuraPlugin } from '../src/index.js';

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

describe('vite-plugin request parsing security', () => {
  let server: ViteDevServer | undefined;
  let root: string | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    if (root) await rm(root, { recursive: true, force: true });
    root = undefined;
  });

  it('rejects protocol-relative URLs and malformed Host headers with 400 and guards /__tasks exactly', async () => {
    root = await mkdtemp(join(tmpdir(), 'vura-vite-sec-'));
    await mkdir(join(root, 'src/api'), { recursive: true });
    await writeFile(join(root, 'src/api/ping.ts'), 'export function GET() { return { ok: true }; }\n');

    server = await createServer({
      root,
      logLevel: 'silent',
      server: { port: 0, host: '127.0.0.1', ws: false, allowedHosts: true },
      plugins: [vuraPlugin({ root })],
    });
    await server.listen();
    const addr = server.httpServer!.address() as { port: number };

    const ok = await fetch(`http://127.0.0.1:${addr.port}/api/ping`);
    expect(ok.status).toBe(200);

    const protoRel = await sendRawHttp(
      addr.port,
      `GET //evil.com/api/ping HTTP/1.1\r\nHost: 127.0.0.1:${addr.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(protoRel.status).toBe(400);

    const badHost = await sendRawHttp(
      addr.port,
      'GET /api/ping HTTP/1.1\r\nHost: evil.com/bad\r\nConnection: close\r\n\r\n',
    );
    expect(badHost.status).toBe(400);

    const nonTasks = await fetch(`http://127.0.0.1:${addr.port}/__tasks-other`);
    expect(nonTasks.status).not.toBe(403);
  });
});
