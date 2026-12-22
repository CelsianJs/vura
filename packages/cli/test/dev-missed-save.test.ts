import { describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { watchMissedSaves } from '../src/commands/standalone-reload.js';
import { lstat, readdir } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';

vi.mock('node:fs/promises', async importOriginal => {
  const io = await importOriginal<typeof import('node:fs/promises')>();
  return { ...io, lstat: vi.fn(io.lstat), readdir: vi.fn(io.readdir) };
});

describe('standalone dev missed save recovery', () => {
  it('reports a scan outage once and reconciles when the same tree becomes readable again', async () => {
    const notify = vi.fn();
    const file = { isDirectory: () => false, isFile: () => true, ino: 1n, mtimeNs: 1n, ctimeNs: 1n, size: 20n } as BigIntStats;
    const stat = vi.mocked(lstat);
    const error = Object.assign(new Error('busy'), { code: 'EACCES' });
    stat.mockResolvedValueOnce(file).mockRejectedValueOnce(error).mockRejectedValueOnce(error)
      .mockResolvedValueOnce(file).mockResolvedValueOnce(file);
    vi.useFakeTimers();
    const stop = watchMissedSaves('/test-only', ['hooks.js'], [], notify, 100);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(notify).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(200);
      expect(notify).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(200);
      expect(notify).toHaveBeenCalledTimes(3);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it('drains the batch after an early error and starts no new reads after stop', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const folders = Array.from({ length: 32 }, (_, i) => 'folder-' + i);
    const notify = vi.fn();
    vi.useFakeTimers();
    vi.mocked(readdir).mockClear();
    const stat = vi.mocked(lstat).mockClear();
    stat.mockRejectedValueOnce(new Error('busy'));
    for (let i = 1; i < folders.length; i++) {
      stat.mockImplementationOnce(async () => {
        await pending;
        return { isDirectory: () => true } as BigIntStats;
      });
    }
    const stop = watchMissedSaves('/test-only', [], folders, notify, 10);
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(stat).toHaveBeenCalledTimes(32);
      expect(notify).not.toHaveBeenCalled();
      stop();
      release();
      await vi.advanceTimersByTimeAsync(500);
      expect(notify).not.toHaveBeenCalled();
      expect(readdir).not.toHaveBeenCalled();
    } finally {
      stop();
      release();
      vi.useRealTimers();
    }
  });

  it('recovers missed edits, replacements, added folders and hooks without following links or firing after close', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dev-missed-'));
    const notify = vi.fn();
    const settle = () => new Promise(r => setTimeout(r, 130));
    const expectChange = async (save: () => Promise<unknown>) => {
      const n = notify.mock.calls.length;
      await save();
      await vi.waitFor(() => expect(notify.mock.calls.length).toBeGreaterThan(n), { timeout: 2000 });
    };
    await mkdir(join(root, 'source'));
    const file = join(root, 'source', 'handler.ts');
    await writeFile(file, 'export const label = 1');
    await mkdir(join(root, 'outside'));
    await symlink(join(root, 'outside'), join(root, 'source', 'linked'), 'junction');
    const stop = watchMissedSaves(root, ['hooks.js'], ['source'], notify, 30);
    try {
      await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1), { timeout: 2000 });
      const initial = notify.mock.calls.length;
      await writeFile(join(root, 'outside', 'other.js'), 'ignored');
      await settle();
      expect(notify).toHaveBeenCalledTimes(initial);
      await expectChange(() => writeFile(file, 'export const label = 2'));
      await writeFile(join(root, 'incoming'), 'export const label = 3');
      await expectChange(() => rename(join(root, 'incoming'), file));
      await expectChange(() => mkdir(join(root, 'source', 'nested')));
      await expectChange(() => writeFile(join(root, 'source', 'nested', 'new.ts'), 'new'));
      await expectChange(() => writeFile(join(root, 'hooks.js'), 'hook'));
      await expectChange(() => rm(file));
      stop();
      const count = notify.mock.calls.length;
      await writeFile(file, 'no listener');
      await settle();
      expect(notify).toHaveBeenCalledTimes(count);
    } finally {
      stop();
      await rm(root, { recursive: true, force: true });
    }
  });
});
