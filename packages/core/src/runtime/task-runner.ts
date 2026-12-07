import { validateTaskInput } from '../validation.js';
import { enqueue } from '../enqueue.js';
import {
  createTaskStep,
  isSuspendSignal,
  type EnqueueFn,
  type LocalChildDispatch,
  type StepRecord,
  type TaskStep,
  type Waitpoint,
} from './steps.js';
import { taskRetryDelay } from '../task-route.js';

/**
 * Metadata for a single execution attempt of a task.
 * Collected by runTaskOnce and surfaced in the task run envelope so callers
 * (the platform, the CLI, the /__tasks admin surface) can see the retry history.
 */
export interface TaskAttempt {
  /** 1-based attempt number. */
  index: number;
  /** ISO timestamp when the attempt started. */
  startedAt: string;
  /** Wall-clock duration of the attempt in milliseconds. */
  durationMs: number;
  /** Safe error message (message only, never a stack) when the attempt failed. */
  error?: string;
}

export interface TaskRunResult {
  status: 'completed' | 'failed' | 'suspended';
  result?: unknown;
  error?: string;
  /** Number of attempts made (= attemptRecords.length). Kept for compatibility. */
  attempts: number;
  /** Per-attempt metadata. Empty on a validation failure. */
  attemptRecords: TaskAttempt[];
  /**
   * Present when the payload failed `input` schema validation. Carries the
   * standard validation kit error body and a 400 status. When set, no handler
   * attempt was made and `attempts` is 0.
   */
  validationError?: { statusCode: 400; body: unknown };
  /**
   * Present when `status === 'suspended'`: the step that suspended the
   * run and the waitpoint the platform must create. Suspension is not a failure
   * and consumes no retry attempt.
   */
  suspended?: { stepKey: string; waitpoint: Waitpoint };
  /**
   * Steps newly completed during this invocation. Surfaced on every
   * terminal outcome so the platform can persist them for replay. Absent/empty
   * when the handler used no steps.
   */
  steps?: Record<string, StepRecord>;
}

/**
 * What a task execution reports, in the shape the platform records runs in:
 * `{ ok, taskName, attempts, result?, error?, suspended?, steps? }`. `ok` is
 * true for a suspended run as well as a completed one.
 */
export interface TaskRunEnvelope {
  ok: boolean;
  taskName: string;
  attempts: TaskAttempt[];
  result?: unknown;
  /** Terminal failure message (mirrors TaskRunResult.error). Failed runs only. */
  error?: string;
  /**
   * Present when the handler suspended on a waitpoint. `ok` stays
   * true — the run is waiting, not failed; the platform must NOT record failure.
   */
  suspended?: { stepKey: string; waitpoint: Waitpoint };
  /** Steps newly completed this invocation. Omitted when empty. */
  steps?: Record<string, StepRecord>;
}

/**
 * The context object passed to a task's POST handler. A handler that reads
 * only `{ attempt, input }` can ignore `runId` and `step`.
 */
export interface TaskHandlerContext {
  attempt: number;
  input: unknown;
  /** The platform run id when dispatched as part of a durable run. */
  runId?: string;
  /** Durable-execution step API. */
  step: TaskStep;
}

export interface TaskRunDefinition {
  name: string;
  config: { retries?: number; timeout?: number };
  handler: (ctx: TaskHandlerContext) => unknown;
  /**
   * Optional `input` schema exported by the task file. When provided, the
   * payload is validated before the first attempt; a failure short-circuits
   * with a 400 (via TaskRunResult.validationError) and consumes no attempts.
   */
  inputSchema?: unknown;
}

/** Options for {@link runTaskOnce}. Only `input` is required. */
export interface RunTaskOnceOptions {
  input: unknown;
  /** Persisted steps from the dispatch. Missing means `{}`: a first run. */
  steps?: Record<string, StepRecord>;
  /** Platform run id handed on to the handler's context. */
  runId?: string;
  /**
   * Whether a durable platform is present. When true, wait steps suspend; when
   * false, they resolve best-effort in-process. Defaults to detecting the
   * platform enqueue env (`VURA_TASK_ENQUEUE_URL` + `VURA_TASK_ENQUEUE_TOKEN`).
   */
  hasPlatform?: boolean;
  /** Enqueue client for `step.enqueue`/`step.waitForTask`. Defaults to `enqueue`. */
  enqueueFn?: EnqueueFn;
  /** Local child dispatcher for off-platform `step.waitForTask`. */
  localChildDispatch?: LocalChildDispatch;
  /** Keep retry and timeout timers alive when the invocation owns the event loop. */
  keepAlive?: boolean;
}

/**
 * Build the additive task run envelope from a TaskRunResult.
 * `result` is included only on success; `suspended` only when waiting.
 * `ok` is true for both completed and suspended runs — only a real failure is
 * `ok: false` (the platform keys failure-recording off this).
 */
export function buildTaskEnvelope(taskName: string, result: TaskRunResult): TaskRunEnvelope {
  const envelope: TaskRunEnvelope = {
    ok: result.status !== 'failed',
    taskName,
    attempts: result.attemptRecords,
  };
  if (result.status === 'completed') {
    envelope.result = result.result;
  }
  if (result.status === 'failed' && typeof result.error === 'string') {
    envelope.error = result.error;
  }
  if (result.status === 'suspended' && result.suspended) {
    envelope.suspended = result.suspended;
  }
  if (result.steps && Object.keys(result.steps).length > 0) {
    envelope.steps = result.steps;
  }
  return envelope;
}

// ─── runTaskOnce ─────────────────────────────────────────────────────────────

/**
 * Run a task once with retry and per-attempt timeout.
 *
 * Attempts = Math.max(1, 1 + retries).
 * Between attempts: exponential backoff capped at 30 s: 100 * 2^(attempt-1) ms.
 * Each attempt races a timeout Promise that rejects after `timeoutMs` ms.
 *
 * Sync handlers are supported: the handler return value is wrapped with
 * Promise.resolve() so `.then` is always available regardless of whether
 * the handler is async or sync.
 */
export async function runTaskOnce(
  def: TaskRunDefinition,
  opts: RunTaskOnceOptions,
): Promise<TaskRunResult> {
  // ── Input-schema validation ──
  // Runs before any attempt so a bad payload short-circuits with a 400 and
  // consumes no retries. Skipped when the task exports no `input` schema.
  let input = opts.input;
  if (def.inputSchema) {
    const validation = validateTaskInput(input, def.inputSchema);
    if (!validation.ok) {
      return {
        status: 'failed',
        error: validation.body.error,
        attempts: 0,
        attemptRecords: [],
        validationError: { statusCode: 400, body: validation.body },
      };
    }
    input = validation.value;
  }

  // ── Durable-step state ──
  // `dispatchSteps` = steps persisted by the platform (replayed, read-only).
  // `newSteps` accumulates steps completed THIS invocation — shared across the
  // internal retry passes below so a mid-handler failure never redoes a step.
  const dispatchSteps: Record<string, StepRecord> = opts.steps ?? {};
  const newSteps: Record<string, StepRecord> = {};
  const env = globalThis.process?.env;
  const hasPlatform = opts.hasPlatform ??
    Boolean(env?.VURA_TASK_ENQUEUE_URL?.trim() && env?.VURA_TASK_ENQUEUE_TOKEN?.trim());
  const enqueueFn: EnqueueFn = opts.enqueueFn ?? enqueue;
  const stepsOut = (): Record<string, StepRecord> | undefined =>
    Object.keys(newSteps).length > 0 ? newSteps : undefined;

  const maxAttempts = Math.max(1, 1 + (def.config.retries ?? 0));
  const timeoutMs = def.config.timeout ?? 30_000;
  let lastError = '';
  const attemptRecords: TaskAttempt[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Backoff before retry (not before first attempt), capped at 30 s
    if (attempt > 1) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, taskRetryDelay(attempt));
        if (!opts.keepAlive) timer.unref?.();
      });
    }

    // Fresh step per pass: shares the memo (`dispatchSteps`/`newSteps`) but keeps
    // its own duplicate-key guard, so a replay of the same key is fine.
    const step = createTaskStep({
      completed: dispatchSteps,
      newSteps,
      hasPlatform,
      enqueueFn,
      localChildDispatch: opts.localChildDispatch,
    });

    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        // Inside .then(), so a synchronous handler that throws rejects the race instead of escaping it.
        Promise.resolve().then(() => def.handler({ attempt, input, runId: opts.runId, step })).then((r) => {
          clearTimeout(timeoutHandle);
          return r;
        }),
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(
            () => reject(new Error(`Task timeout after ${timeoutMs}ms`)),
            timeoutMs,
          );
          if (!opts.keepAlive) timeoutHandle.unref?.();
        }),
      ]);
      attemptRecords.push({ index: attempt, startedAt, durationMs: Date.now() - startedAtMs });
      return { status: 'completed', result, attempts: attempt, attemptRecords, steps: stepsOut() };
    } catch (err: unknown) {
      clearTimeout(timeoutHandle);
      // A suspend is not a failure and consumes no attempt: return the
      // waitpoint + any steps completed before the suspend, without recording
      // this pass as an attempt.
      if (isSuspendSignal(err)) {
        return {
          status: 'suspended',
          attempts: attemptRecords.length,
          attemptRecords,
          suspended: { stepKey: err.stepKey, waitpoint: err.waitpoint },
          steps: stepsOut(),
        };
      }
      // A non-Error throw is reported by its text; an Error by its message, never its stack.
      if (err instanceof Error) {
        lastError = err.message;
      } else if (typeof err === 'string') {
        lastError = err;
      } else {
        try {
          lastError = JSON.stringify(err);
        } catch {
          lastError = String(err);
        }
      }
      attemptRecords.push({ index: attempt, startedAt, durationMs: Date.now() - startedAtMs, error: lastError });
    }
  }

  return { status: 'failed', error: lastError, attempts: maxAttempts, attemptRecords, steps: stepsOut() };
}
