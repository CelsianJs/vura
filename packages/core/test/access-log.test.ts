/**
 * The opt-in access log: one line per request through getLogger(), the path
 * without its query string, the level by status, off unless asked for.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { request } from 'node:http';
import { startVuraServer, accessLogFromEnv, type VuraServer } from '../src/runtime/server.js';
import { createLogger, getLogger, setDefaultLogger } from '../src/logger.js';

let srv: VuraServer | undefined;
const previousLogger = getLogger();

afterEach(async () => {
  await srv?.close();
  srv = undefined;
  setDefaultLogger(previousLogger);
});

/** Capture what the default logger writes, as parsed JSON lines. */
function captureLog(): Array<Record<string, unknown>> {
  const lines: Array<Record<string, unknown>> = [];
  setDefaultLogger(createLogger({ format: 'json', level: 'debug', write: (out) => { lines.push(JSON.parse(out)); } }));
  return lines;
}

async function start(accessLog?: boolean): Promise<string> {
  srv = await startVuraServer({
    port: 0,
    host: '127.0.0.1',
    installSignalHandlers: false,
    accessLog,
    pages: [],
    apiRoutes: [{
      urlPattern: '/api/hello',
      methods: ['GET'],
      kind: 'serverless',
      hasWebsocket: false,
      filePath: 'src/api/hello.ts',
      config: {},
      module: {
        GET: () => ({ ok: true }),
      },
    }],
  });
  return `http://127.0.0.1:${srv.port}`;
}

/** The log flushes on the response's 'close', just after the body arrives. */
async function settle(lines: unknown[], count: number): Promise<void> {
  for (let i = 0; i < 50 && lines.length < count; i++) await new Promise((r) => setTimeout(r, 10));
}

describe('access log', () => {
  it('logs one line per request with the path but not the query string', async () => {
    const lines = captureLog();
    const base = await start(true);
    const response = await fetch(`${base}/api/hello?token=s3cret`, { headers: { 'x-request-id': 'req-42' } });
    expect(response.status).toBe(200);
    await settle(lines, 1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 'info',
      msg: 'request end',
      requestId: 'req-42',
      method: 'GET',
      path: '/api/hello',
      status: 200,
    });
    expect(typeof lines[0]!.durationMs).toBe('number');
    expect(JSON.stringify(lines)).not.toContain('s3cret');
  });

  it('logs a 4xx as warn and makes up an id for a missing or unusable x-request-id', async () => {
    const lines = captureLog();
    const base = await start(true);
    expect((await fetch(`${base}/api/missing`, { headers: { 'x-request-id': 'has spaces\tand tabs' } })).status).toBe(404);
    await settle(lines, 1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'warn', path: '/api/missing', status: 404 });
    expect(lines[0]!.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('logs a request the client abandons as 499', async () => {
    const lines = captureLog();
    srv = await startVuraServer({
      port: 0,
      host: '127.0.0.1',
      installSignalHandlers: false,
      accessLog: true,
      pages: [],
      apiRoutes: [{
        urlPattern: '/api/slow',
        methods: ['GET'],
        kind: 'serverless',
        hasWebsocket: false,
        filePath: 'src/api/slow.ts',
        config: {},
        module: { GET: () => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 300)) },
      }],
    });
    await new Promise<void>((resolve) => {
      const req = request({ host: '127.0.0.1', port: srv!.port, path: '/api/slow' });
      req.on('error', () => resolve());
      req.end();
      setTimeout(() => { req.destroy(); resolve(); }, 50);
    });
    await settle(lines, 1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'warn', path: '/api/slow', status: 499 });
  });

  it('is off by default', async () => {
    const lines = captureLog();
    const previous = process.env.VURA_ACCESS_LOG;
    delete process.env.VURA_ACCESS_LOG;
    try {
      const base = await start();
      expect((await fetch(`${base}/api/hello`)).status).toBe(200);
      await new Promise((r) => setTimeout(r, 50));
      expect(lines).toEqual([]);
    } finally {
      if (previous !== undefined) process.env.VURA_ACCESS_LOG = previous;
    }
  });

  it('reads VURA_ACCESS_LOG', () => {
    for (const value of ['1', 'true', 'YES', ' yes ']) expect(accessLogFromEnv({ VURA_ACCESS_LOG: value })).toBe(true);
    for (const value of [undefined, '', '0', 'false', 'no', 'on']) expect(accessLogFromEnv({ VURA_ACCESS_LOG: value })).toBe(false);
  });
});
