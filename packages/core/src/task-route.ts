// Task route name and run config. No imports, so `vura build` can use it without loading the task runtime.

/** A task's name: its route pattern without `/api/`, `/` as `.` (`/api/jobs/notify` is `jobs.notify`). */
export function taskNameFromPattern(urlPattern: string): string {
  return urlPattern.replace(/^\/api\//, '').replace(/\//g, '.');
}

/** A task route's `retries` (default 0) and `timeout` in ms (default 30 s), for runTaskOnce. */
export function taskRunConfig(config: Record<string, unknown>): { retries: number; timeout: number } {
  return {
    retries: typeof config.retries === 'number' ? config.retries : 0,
    timeout: typeof config.timeout === 'number' ? config.timeout : 30_000,
  };
}
