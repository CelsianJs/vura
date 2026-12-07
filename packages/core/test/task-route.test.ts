/**
 * Task names and run settings come from one place. The Node server, the
 * generated task entry, `vura tasks`, the Vite plugin and the Cloudflare
 * worker all name a task and default its retries and timeout through these.
 */
import { describe, expect, it } from 'vitest';
import { taskNameFromPattern, taskRunConfig } from '../src/task-route.js';

describe('taskNameFromPattern', () => {
  it('strips the /api/ prefix and turns slashes into dots', () => {
    expect(taskNameFromPattern('/api/report')).toBe('report');
    expect(taskNameFromPattern('/api/jobs/notify')).toBe('jobs.notify');
    expect(taskNameFromPattern('/api/a/b/c')).toBe('a.b.c');
  });
});

describe('taskRunConfig', () => {
  it('defaults retries to 0 and timeout to 30 seconds', () => {
    expect(taskRunConfig({})).toEqual({ retries: 0, timeout: 30_000 });
  });

  it('keeps numeric values, including 0', () => {
    expect(taskRunConfig({ retries: 3, timeout: 0 })).toEqual({ retries: 3, timeout: 0 });
  });

  it('ignores values that are not numbers', () => {
    expect(taskRunConfig({ retries: '3', timeout: '5000' })).toEqual({ retries: 0, timeout: 30_000 });
  });
});
