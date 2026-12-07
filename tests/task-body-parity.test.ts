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

describe('task input from POST /__tasks/<name>', () => {
  const expected = POSTS.map(post => post.expected);

  it('is the whole body without X-Vura-Task-Id and body.input with it, on the Node server', async () => {
    const root = await project();
    const [route] = (await buildManifest(root)).api;
    const previous = process.env.VURA_TASK_SYNC;
    process.env.VURA_TASK_SYNC = '1';
    cleanups.push(async () => { if (previous === undefined) delete process.env.VURA_TASK_SYNC; else process.env.VURA_TASK_SYNC = previous; });
    const server = await startVuraServer({
      port: 0, pages: [],
      apiRoutes: [{ ...route, module: { POST: (ctx: { input: unknown }) => ({ input: ctx.input }) } }],
    });
    cleanups.push(() => server.close());
    expect(await inputsSeen(`http://127.0.0.1:${server.port}`)).toEqual(expected);
  });

  it('is the same in vura dev', async () => {
    const root = await project();
    const server = await startStandaloneServer(await buildManifest(root), { projectRoot: root, host: '127.0.0.1', port: 0 });
    cleanups.push(() => server.close());
    expect(await inputsSeen(`http://127.0.0.1:${server.port}`)).toEqual(expected);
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
    expect(await inputsSeen(`http://127.0.0.1:${(server.httpServer!.address() as { port: number }).port}`)).toEqual(expected);
  }, 30_000);
});
