/**
 * One task input on every server. `POST /__tasks/<name>` hands the task the
 * body as posted, and only a platform dispatch (`X-Vura-Task-Id`) is unwrapped
 * to `body.input`. The Node server does this in production; `vura dev` and the
 * Vite plugin must give a task the same input, or a payload with its own
 * `input` field runs differently in dev.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { buildManifest } from '../packages/core/src/manifest.js';
import { startVuraServer } from '../packages/core/src/runtime/server.js';
import { startStandaloneServer } from '../packages/cli/src/commands/dev.js';
import { vuraPlugin } from '../packages/vite-plugin/src/index.js';

const TASK_SOURCE = "export const route = { kind: 'task' };\nexport function POST(ctx) { return { input: ctx.input }; }\n";

/** Answers the run's id and a step's result, which a persisted step record replays. */
const DURABLE_SOURCE = "export const route = { kind: 'task' };\nexport async function POST(ctx) { return { runId: ctx.runId, charged: await ctx.step.run('charge', () => 'ran again') }; }\n";
/** The same task for the Node server, which takes loaded modules. */
async function durablePost(ctx: { runId?: string; step: { run(key: string, fn: () => string): Promise<string> } }) {
  return { runId: ctx.runId, charged: await ctx.step.run('charge', () => 'ran again') };
}
const PLATFORM_DISPATCH = {
  headers: { 'x-vura-task-id': 'task-1' },
  body: { taskId: 'task-1', attempt: 1, input: {}, runId: 'run-7', steps: { charge: { status: 'completed', output: 'charged once' } } },
};
const REPLAYED = { runId: 'run-7', charged: 'charged once' };

/** Off the platform, step.waitForTask runs the child in-process and answers its result. */
const PARENT_SOURCE = "export const route = { kind: 'task' };\nexport async function POST(ctx) { return ctx.step.waitForTask('double', 'child', 21); }\n";
const CHILD_SOURCE = "export const route = { kind: 'task' };\nexport function POST(ctx) { return ctx.input * 2; }\n";
const CHILD_RESULT = { ok: true, result: 42 };

const POSTS = [
  { headers: {}, expected: { input: 1, other: 2 } },
  { headers: { 'x-vura-task-id': 'run-1' }, expected: 1 },
];

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'vura-task-body-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src/api'), { recursive: true });
  await writeFile(join(root, 'src/api/echo.ts'), TASK_SOURCE);
  await writeFile(join(root, 'src/api/durable.ts'), DURABLE_SOURCE);
  await writeFile(join(root, 'src/api/parent.ts'), PARENT_SOURCE);
  await writeFile(join(root, 'src/api/child.ts'), CHILD_SOURCE);
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  return root;
}

async function inputsSeen(base: string): Promise<unknown[]> {
  const seen: unknown[] = [];
  for (const { headers } of POSTS) {
    const response = await fetch(`${base}/__tasks/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ input: 1, other: 2 }),
    });
    expect(response.status).toBe(200);
    seen.push(((await response.json()) as { result: { input: unknown } }).result.input);
  }
  return seen;
}

async function taskResult(base: string, task: string, headers: Record<string, string>, body: unknown): Promise<unknown> {
  const response = await fetch(`${base}/__tasks/${task}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: unknown }).result;
}

/** The durable-run answers every server must share: replay under the dispatch's runId, and a local child run. */
async function expectDurableRuns(base: string): Promise<void> {
  expect(await taskResult(base, 'durable', PLATFORM_DISPATCH.headers, PLATFORM_DISPATCH.body)).toEqual(REPLAYED);
  expect(await taskResult(base, 'parent', {}, null)).toEqual(CHILD_RESULT);
}

describe('task input from POST /__tasks/<name>', () => {
  const expected = POSTS.map(post => post.expected);

  it('is the whole body without X-Vura-Task-Id and body.input with it, on the Node server', async () => {
    const root = await project();
    const routes = (await buildManifest(root)).api;
    const route = routes.find(r => r.urlPattern === '/api/echo')!;
    const durable = routes.find(r => r.urlPattern === '/api/durable')!;
    const parent = routes.find(r => r.urlPattern === '/api/parent')!;
    const child = routes.find(r => r.urlPattern === '/api/child')!;
    const previous = process.env.VURA_TASK_SYNC;
    process.env.VURA_TASK_SYNC = '1';
    cleanups.push(async () => { if (previous === undefined) delete process.env.VURA_TASK_SYNC; else process.env.VURA_TASK_SYNC = previous; });
    const server = await startVuraServer({
      port: 0, pages: [],
      apiRoutes: [
        { ...route, module: { POST: (ctx: { input: unknown }) => ({ input: ctx.input }) } },
        { ...durable, module: { POST: durablePost } },
        { ...parent, module: { POST: (ctx: { step: { waitForTask(key: string, task: string, payload: unknown): Promise<unknown> } }) => ctx.step.waitForTask('double', 'child', 21) } },
        { ...child, module: { POST: (ctx: { input: number }) => ctx.input * 2 } },
      ],
    });
    cleanups.push(() => server.close());
    expect(await inputsSeen(`http://127.0.0.1:${server.port}`)).toEqual(expected);
    await expectDurableRuns(`http://127.0.0.1:${server.port}`);
  });

  it('is the same in vura dev', async () => {
    const root = await project();
    const server = await startStandaloneServer(await buildManifest(root), { projectRoot: root, host: '127.0.0.1', port: 0 });
    cleanups.push(() => server.close());
    expect(await inputsSeen(`http://127.0.0.1:${server.port}`)).toEqual(expected);
    await expectDurableRuns(`http://127.0.0.1:${server.port}`);
  }, 30_000);

  it('is the same in the Vite plugin', async () => {
    const root = await project();
    const server = await createServer({
      root, configFile: false, logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 },
      plugins: [vuraPlugin({ root })],
    });
    await server.listen();
    cleanups.push(() => server.close());
    const base = `http://127.0.0.1:${(server.httpServer!.address() as { port: number }).port}`;
    expect(await inputsSeen(base)).toEqual(expected);
    await expectDurableRuns(base);
  }, 30_000);
});
