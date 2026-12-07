import { describe, expect, it } from 'vitest';
import { cloudflareScheduled, lambdaScheduled, withProject } from './target-harness.js';

const cron = '0 3 * * *';
const task = `
export const route = { kind: 'task', schedule: '${cron}', retries: 2, timeout: 5000 };
let calls = 0;
export async function POST(ctx) {
  const output = ctx.step && await ctx.step.run('prepare', () => ++calls);
  if (ctx.attempt === 1) throw new Error('try again');
  return { attempt: ctx.attempt, input: ctx.input, output, calls };
}
`;
const result = { attempt: 2, input: { _cron: true, _schedule: cron }, output: 1, calls: 1 };
const slowTask = `
export const route = { kind: 'task', schedule: '${cron}', timeout: 10 };
export async function POST() {
  await new Promise(resolve => setTimeout(resolve, 100));
  return 'too late';
}
`;

describe('generated scheduled task handlers', () => {
  it('retries a failed Worker attempt and replays its completed step', async () => {
    await withProject({ 'job.ts': task }, async project => {
      expect(await cloudflareScheduled(project, cron)).toEqual([{ task: 'job', status: 'completed', result }]);
    });
  });

  it('retries a failed Lambda attempt and replays its completed step', async () => {
    await withProject({ 'job.ts': task }, async project => {
      const { invocation, timeout } = await lambdaScheduled(project);
      expect(invocation).toEqual({ status: 200, body: { status: 'completed', result } });
      expect(timeout).toBeGreaterThan(15.6);
    });
  });

  it('returns a failed Worker result when the task times out', async () => {
    await withProject({ 'job.ts': slowTask }, async project => {
      expect(await cloudflareScheduled(project, cron)).toEqual([
        { task: 'job', status: 'failed', error: 'Task timeout after 10ms' },
      ]);
    });
  });

  it('rejects the Lambda invocation when the task times out', async () => {
    await withProject({ 'job.ts': slowTask }, async project => {
      expect((await lambdaScheduled(project)).invocation).toEqual({ error: 'Task timeout after 10ms' });
    });
  });
});
