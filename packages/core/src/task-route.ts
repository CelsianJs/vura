// Task route name, run config and dispatch. No runtime imports, so `vura build` can use it without loading the task runtime.
import type { StepRecord } from './runtime/steps.js';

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

/** Backoff in ms before a retry, given its 1-based attempt number. */
export function taskRetryDelay(attempt: number): number {
  return Math.min(100 * 2 ** (attempt - 1), 30_000);
}

/** What a POST to `/__tasks/<name>` asks to run. */
export interface TaskDispatch {
  input: unknown;
  /** The platform wrapper's `runId` and `steps`, for durable replay. */
  runId: string | undefined;
  steps: Record<string, StepRecord>;
  /** `X-Vura-Task-Id` was sent: the platform dispatched this run. */
  platform: boolean;
  /** `X-Vura-Cron: true`: synthetic input, which is not validated. */
  cron: boolean;
}

/**
 * Read a task POST by the platform dispatch header protocol, for the Node
 * server, `vura dev` and the Vite plugin. The Vura control plane POSTs a wrapper
 * `{ taskId, input, attempt, runId?, steps? }` with `X-Vura-Task-Id: <id>`, and
 * the payload is `body.input`; `X-Vura-Cron: true` marks synthetic input, which
 * is not validated. Without the task id header the whole body is the input.
 */
export function readTaskDispatch(body: unknown, headers: Record<string, string | string[] | undefined>): TaskDispatch {
  const header = (name: string) => { const value = headers[name]; return (Array.isArray(value) ? value[0] : value) ?? ''; };
  const platform = header('x-vura-task-id') !== '';
  const wrapper = (platform && body && typeof body === 'object' ? body : {}) as { input?: unknown; runId?: unknown; steps?: unknown };
  return {
    input: platform ? wrapper.input : body,
    runId: typeof wrapper.runId === 'string' ? wrapper.runId : undefined,
    steps: wrapper.steps && typeof wrapper.steps === 'object' ? (wrapper.steps as Record<string, StepRecord>) : {},
    platform,
    cron: header('x-vura-cron').toLowerCase() === 'true',
  };
}
