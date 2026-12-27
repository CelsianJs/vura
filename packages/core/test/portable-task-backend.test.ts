import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { build, buildManifest } from '../src/index.js';
import { deliver, type TaskEntry } from './portable-task-backend.js';

const secret = randomUUID();
const bearer = 'Bearer ' + secret;
const run = () => ({ runId: randomUUID(), input: { units: 3 }, steps: {} });
let entry: TaskEntry;
let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vura-portable-'));
  await mkdir(join(root, 'src/api'), { recursive: true });
  await writeFile(join(root, 'src/api/estimate.ts'), `
    export const route = { kind: 'task', retries: 1, timeout: 5000 };
    export const input = {
      safeParse(value) {
        return Number.isSafeInteger(value?.units)
          ? { success: true, data: { units: value.units } }
          : { success: false, error: { issues: [{ path: ['units'], message: 'Expected units' }] } };
      }
    };
    export async function POST({ input, runId, step, attempt }) {
      const cost = await step.run('quote', () => input.units * 10);
      const answer = await step.waitForToken('approval');
      if (answer.timedOut) throw new Error('Approval expired');
      if (attempt === 1) throw new Error('Try once more');
      return { runId, cost, accepted: answer.payload };
    }
  `);
  await build(await buildManifest(root), {}, root);
  const artifact = join(root, 'dist/functions/task_api_estimate/index.js');
  entry = (await import(pathToFileURL(artifact).href)).default;
});

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

it('denies an unauthenticated delivery before invoking the artifact', async () => {
  const fetch = vi.fn();
  await expect(deliver({ fetch }, secret, 'Bearer wrong', run())).rejects.toThrow('Unauthorized');
  expect(fetch).not.toHaveBeenCalled();
});

it('does not let input supply a cron exemption or a completed step', async () => {
  const job = { ...run(), input: { cron: true, steps: { approval: true } } };
  expect(await deliver(entry, secret, bearer, job)).toEqual({ state: 'invalid', attempts: [] });
});

it('parks a successful suspension without counting a failed attempt', async () => {
  expect(await deliver(entry, secret, bearer, run())).toMatchObject({
    state: 'waiting', attempts: [],
    steps: { quote: { status: 'completed', output: 30 } },
    suspended: { stepKey: 'approval', waitpoint: { kind: 'TOKEN' } },
  });
});

it('resumes the same run with saved output and one host delivery for both attempts', async () => {
  const job = run();
  const parked = await deliver(entry, secret, bearer, job);
  if (parked.state !== 'waiting') throw new Error('Expected suspension');
  const steps = {
    ...parked.steps,
    [parked.suspended.stepKey]: { status: 'completed' as const, output: { payload: true } },
  };
  const fetch = vi.fn((request: Request) => entry.fetch(request));
  const done = await deliver({ fetch }, secret, bearer, { ...job, steps });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(done).toMatchObject({
    state: 'completed', result: { runId: job.runId, accepted: true, cost: 30 },
    attempts: [{ index: 1, error: 'Try once more' }, { index: 2 }],
  });
  expect(done).not.toHaveProperty('steps.quote');
});

it('reports exhausted application retries as failure', async () => {
  const steps = { approval: { status: 'timed_out' as const, output: { timedOut: true } } };
  expect(await deliver(entry, secret, bearer, { ...run(), steps })).toMatchObject({
    state: 'failed', attempts: [{ index: 1 }, { index: 2 }], error: 'Approval expired',
  });
});

const job = run();
const success = { index: 1, startedAt: '2026-01-01T00:00:00Z', durationMs: 10 };
const second = { ...success, index: 2 };
const result = { runId: job.runId, cost: 30, accepted: true };
const valid = { taskName: 'estimate', ok: true, attempts: [success], result };
const parked = { taskName: 'estimate', ok: true, attempts: [],
  suspended: { stepKey: 'approval', waitpoint: { kind: 'TOKEN' } } };
const quote = { status: 'completed' as const, output: 30 };
const approval = { status: 'completed' as const, output: { payload: true } };
it.each([
  ['malformed quote', 200, { ...parked, steps: { quote: { ...quote, status: 'unknown' } } }, {}],
  ['missing quote', 200, parked, {}],
  ['inconsistent quote', 200, { ...parked, steps: { quote: { ...quote, output: -1 } } }, {}],
  ['unrecognized waitpoint fields', 200, { ...parked, steps: { quote }, suspended: {
    stepKey: 'approval', waitpoint: { kind: 'TOKEN', timeoutSeconds: -1 },
  } }, {}],
  ['successful attempt before suspension', 200, { ...parked, attempts: [success], steps: { quote } }, {}],
  ['two successful attempts', 200, { ...valid, attempts: [success, second] }, { quote, approval }],
  ['incomplete result', 200, { ...valid, result: { runId: job.runId } }, { quote, approval }],
  ['wrong approval', 200, { ...valid, result: { ...result, accepted: false } }, { quote, approval }],
  ['wrong run ID', 200, { ...valid, result: { ...result, runId: 'other' } }, { quote, approval }],
  ['overwritten quote', 200, { ...valid, steps: { quote } }, { quote, approval }],
  ['success in failure envelope', 500, { ...valid, ok: false, error: 'failed' }, { quote, approval }],
  ['result on failure', 500, { ...valid, ok: false, error: 'failed', attempts: [{ ...success, error: 'failed' }] }, { quote, approval }],
  ['success in validation rejection', 400, { ...valid, code: 'VALIDATION_FAILED', error: 'invalid', details: [] }, {}],
] as const)('rejects %s', async (_label, status, body, steps) => {
  const fetch = async () => Response.json(body, { status });
  await expect(deliver({ fetch }, secret, bearer, { ...job, steps })).rejects.toThrow('Unexpected');
});

it('rejects a malformed saved quote before calling the worker', async () => {
  const fetch = vi.fn();
  const steps = { quote: { ...quote, output: 'unverified' }, approval };
  await expect(deliver({ fetch }, secret, bearer, { ...job, steps })).rejects.toThrow('Unexpected');
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  { ok: true },
  { ok: true, taskName: 'estimate', attempts: [{}] },
  { ok: true, taskName: 'estimate', attempts: [], suspended: { stepKey: 'approval', waitpoint: { kind: 'OTHER' } } },
])('does not acknowledge malformed success %j', async (body) => {
  const fetch = async () => Response.json(body);
  await expect(deliver({ fetch }, secret, bearer, run())).rejects.toThrow('Unexpected');
});
