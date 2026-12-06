/**
 * Errors from user code that the runtime survives are reported, not dropped:
 * a custom error page or global error handler that throws, an SSE onClose
 * callback, a WebSocket message or close handler, a routes directory the
 * scan cannot read, and a child task step.waitForTask cannot start in local dev.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { renderErrorPage, reportError, setGlobalErrorHandler } from '../src/errors.js';
import { createSSEChannel } from '../src/streaming.js';
import { createHotPeer } from '../src/runtime/hot.js';
import { buildManifest } from '../src/manifest.js';
import { createTaskStep } from '../src/runtime/steps.js';

afterEach(() => { vi.restoreAllMocks(); });

function quietConsoleError() {
  return vi.spyOn(console, 'error').mockImplementation(() => {});
}

describe('reported errors', () => {
  it('a custom error page handler that throws: logged, default page sent', () => {
    const error = quietConsoleError();
    const boom = new Error('template missing');
    const result = renderErrorPage(new Error('original'), { mode: 'production', customHandler: () => { throw boom; } });
    expect(result.statusCode).toBe(500);
    expect(result.html).toContain('500');
    expect(error).toHaveBeenCalledWith('[vura] custom error page handler threw; sending the default error page:', boom);
  });

  it('a global error handler that throws: logged, not thrown', () => {
    const error = quietConsoleError();
    const boom = new Error('sentry down');
    setGlobalErrorHandler(() => { throw boom; });
    try {
      expect(() => reportError(new Error('original'))).not.toThrow();
    } finally {
      setGlobalErrorHandler(null as never);
    }
    expect(error).toHaveBeenCalledWith('[vura] global error handler threw:', boom);
  });

  it('an SSE onClose callback that throws: logged, the next callback still runs', () => {
    const error = quietConsoleError();
    const res = Object.assign(new EventEmitter(), {
      writableEnded: false, headersSent: false,
      writeHead() {}, write() { return true; }, end() {},
    });
    const channel = createSSEChannel(res as never, { keepalive: 0 });
    const boom = new Error('cleanup failed');
    let second = false;
    channel.onClose(() => { throw boom; });
    channel.onClose(() => { second = true; });
    res.emit('close');
    expect(second).toBe(true);
    expect(error).toHaveBeenCalledWith('[vura] SSE onClose callback threw:', boom);
  });

  it('a WebSocket message or close handler that throws: logged', () => {
    const error = quietConsoleError();
    const rawWs = new EventEmitter();
    const peer = createHotPeer({ id: 'c1', send() {}, close() {} } as never, rawWs as never, { broadcast() {} } as never, '/api/live');
    const onMessage = new Error('bad frame');
    const onClose = new Error('bad close');
    peer.on('message', () => { throw onMessage; });
    peer.on('close', () => { throw onClose; });
    rawWs.emit('message', Buffer.from('hi'), false);
    rawWs.emit('close', 1000, Buffer.from(''));
    expect(error).toHaveBeenCalledWith('[vura] WebSocket message handler threw:', onMessage);
    expect(error).toHaveBeenCalledWith('[vura] WebSocket close handler threw:', onClose);
  });

  it.skipIf(process.getuid?.() === 0)('a routes directory the scan cannot read fails the scan instead of dropping its routes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vura-unreadable-'));
    const pages = join(root, 'src', 'pages');
    mkdirSync(pages, { recursive: true });
    writeFileSync(join(pages, 'index.tsx'), 'export default () => null;\n');
    chmodSync(pages, 0o000);
    try {
      await expect(buildManifest(root)).rejects.toThrow(/EACCES/);
    } finally {
      chmodSync(pages, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a routes directory that does not exist is still just empty', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vura-empty-'));
    try {
      const manifest = await buildManifest(root);
      expect(manifest.pages).toEqual([]);
      expect(manifest.api).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('step.waitForTask off-platform: a child task that cannot be started is logged, and the step continues', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const step = createTaskStep({
      completed: {},
      newSteps: {},
      hasPlatform: false,
      enqueueFn: async () => { throw new Error('queue down'); },
    });
    await expect(step.waitForTask('child', 'send-email', { to: 'a' })).resolves.toEqual({ ok: true });
    expect(warn).toHaveBeenCalledWith('[vura] step.waitForTask could not start child task send-email:', expect.objectContaining({ message: 'queue down' }));
  });
});
