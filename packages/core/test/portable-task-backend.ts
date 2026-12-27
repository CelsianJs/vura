// Example for one trusted, pinned artifact, not a public HTTP endpoint.
// In an installed project import these public exports from @celsian/vura-core.
import { isTaskAdminRequestAuthorized, type StepRecord, type TaskRunEnvelope } from '../src/index.js';

export type TaskEntry = { fetch(request: Request): Promise<Response> };
type Delivery = { runId: string; input: unknown; steps: Record<string, StepRecord> };

function only(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => keys.includes(key));
}

// These are the two records accepted by the estimate task, not a generic
// deserializer for arbitrary workflows. Never give a worker a corrupt journal.
function checkSteps(steps: Delivery['steps'], input: unknown) {
  if (!only(steps, 'quote', 'approval')) throw new Error('Unexpected journal');
  const { quote, approval } = steps;
  if ('quote' in steps && !(only(quote, 'status', 'output') && quote.status === 'completed' &&
      input && typeof input === 'object' && 'units' in input && typeof input.units === 'number' &&
      Number.isSafeInteger(input.units) && quote.output === input.units * 10)) throw new Error('Unexpected quote');
  if ('approval' in steps && !(only(approval, 'status', 'output') && (
    (approval.status === 'timed_out' && (approval.output === undefined ||
      (only(approval.output, 'timedOut') && approval.output.timedOut === true))) ||
    (approval.status === 'completed' && only(approval.output, 'payload') && typeof approval.output.payload === 'boolean')
  ))) throw new Error('Unexpected approval');
}

export async function deliver(entry: TaskEntry, secret: string, authorization: string, job: Delivery) {
  if (!isTaskAdminRequestAuthorized({ authorization }, undefined, {
    NODE_ENV: 'production', VURA_TASK_SECRET: secret,
  })) throw new Error('Unauthorized');

  // Only input comes from the caller. Never forward their headers to the task.
  const { runId, input, steps } = job;
  if (!runId || runId !== runId.trim()) throw new Error('Missing run ID');
  checkSteps(steps, input);
  const taskId = runId;
  const request = new Request('https://worker.invalid/__tasks/estimate', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-vura-task-id': taskId },
    body: JSON.stringify({ taskId, runId, input, steps, attempt: 1 }),
  });

  // A short-lived Node process may otherwise exit during Vura's unref'ed timers.
  const keepAlive = setInterval(() => {}, 60_000);
  try {
    const response = await entry.fetch(request);
    const body = await response.json();
    if (response.status === 400 && only(body, 'error', 'code', 'details') &&
        body.code === 'VALIDATION_FAILED' && typeof body.error === 'string' &&
        Array.isArray(body.details) && body.details.length && body.details.every(detail =>
          detail?.target === 'body' && Array.isArray(detail.issues) && detail.issues.length &&
          detail.issues.every((issue: unknown) => only(issue, 'path', 'message', 'code') &&
            typeof issue.path === 'string' && typeof issue.message === 'string'))) {
      return { state: 'invalid' as const, attempts: [] };
    }
    // Fail closed on an unexpected reply. A successful dispatch can still park.
    const envelope: TaskRunEnvelope = body;
    if (envelope?.taskName !== 'estimate' || !Array.isArray(envelope.attempts) || envelope.attempts.length > 2 ||
        envelope.attempts.some((record, i) =>
          !only(record, 'index', 'startedAt', 'durationMs', 'error') ||
          record.index !== i + 1 || typeof record.startedAt !== 'string' || !Number.isFinite(Date.parse(record.startedAt)) ||
          !Number.isSafeInteger(record.durationMs) || record.durationMs < 0 ||
          (record.error !== undefined && typeof record.error !== 'string') ||
          (i < envelope.attempts.length - 1 && record.error === undefined))) {
      throw new Error('Unexpected task envelope');
    }
    const { ok, attempts, suspended, result, steps: delta = {} } = envelope;
    checkSteps(delta, input);
    if (delta.approval || (steps.quote && delta.quote)) throw new Error('Unexpected journal replacement');
    const quote = steps.quote ?? delta.quote;
    const common = ['taskName', 'attempts', 'ok', 'steps'];
    if (response.status === 200 && ok === true && only(envelope, ...common, 'suspended') &&
        quote && !steps.approval && attempts.every(a => a.error !== undefined) &&
        only(suspended, 'stepKey', 'waitpoint') && suspended.stepKey === 'approval' &&
        only(suspended.waitpoint, 'kind') && suspended.waitpoint.kind === 'TOKEN') {
      return { ...envelope, state: 'waiting' as const, suspended };
    }
    const last = attempts.at(-1);
    if (response.status === 500 && ok === false && only(envelope, ...common, 'error') &&
        typeof envelope.error === 'string' && last?.error === envelope.error) {
      return { ...envelope, state: 'failed' as const };
    }
    const answer = steps.approval?.output;
    if (response.status === 200 && ok === true && only(envelope, ...common, 'result') &&
        last && last.error === undefined && quote && steps.approval?.status === 'completed' &&
        only(answer, 'payload') && only(result, 'runId', 'cost', 'accepted') &&
        result.runId === runId && result.cost === quote.output && result.accepted === answer.payload) {
      return { ...envelope, state: 'completed' as const };
    }
    throw new Error('Unexpected task outcome');
  } finally {
    clearInterval(keepAlive);
  }
}
