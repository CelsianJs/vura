// Example for one trusted, pinned artifact, not a public HTTP endpoint.
// In an installed project import these public exports from @celsian/vura-core.
import { isTaskAdminRequestAuthorized, type StepRecord, type TaskRunEnvelope } from '../src/index.js';

export type TaskEntry = { fetch(request: Request): Promise<Response> };
type Delivery = { runId: string; input: unknown; steps: Record<string, StepRecord> };

export async function deliver(entry: TaskEntry, secret: string, authorization: string, job: Delivery) {
  if (!isTaskAdminRequestAuthorized({ authorization }, undefined, {
    NODE_ENV: 'production', VURA_TASK_SECRET: secret,
  })) throw new Error('Unauthorized');

  // Only input comes from the caller. Never forward their headers to the task.
  const { runId, input, steps } = job;
  if (!runId || runId !== runId.trim()) throw new Error('Missing run ID');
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
    if (response.status === 400 && body?.code === 'VALIDATION_FAILED') {
      return { state: 'invalid' as const, attempts: [] };
    }
    // Fail closed on an unexpected reply. A successful dispatch can still park.
    const envelope: TaskRunEnvelope = body;
    if (envelope?.taskName !== 'estimate' || !Array.isArray(envelope.attempts) ||
        envelope.attempts.some((record, i) =>
          record?.index !== i + 1 || !Number.isFinite(Date.parse(record.startedAt)) ||
          !Number.isSafeInteger(record.durationMs) || record.durationMs < 0 ||
          (record.error !== undefined && typeof record.error !== 'string'))) {
      throw new Error('Unexpected task envelope');
    }
    const { ok, attempts, suspended } = envelope;
    if (response.status === 200 && ok === true && suspended?.stepKey === 'approval' &&
        suspended.waitpoint?.kind === 'TOKEN' && !('result' in envelope) && !('error' in envelope)) {
      return { ...envelope, state: 'waiting' as const, suspended };
    }
    if (!('suspended' in envelope) && attempts.length) {
      if (response.status === 500 && ok === false) return { ...envelope, state: 'failed' as const };
      if (response.status === 200 && ok === true && !('error' in envelope) && !('error' in attempts.at(-1)!) &&
          typeof envelope.result === 'object' && envelope.result !== null &&
          'runId' in envelope.result && envelope.result.runId === runId) {
        return { ...envelope, state: 'completed' as const };
      }
    }
    throw new Error('Unexpected task outcome');
  } finally {
    clearInterval(keepAlive);
  }
}
