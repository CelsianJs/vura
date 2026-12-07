/**
 * Every command whose help lists `--json` prints JSON and nothing else on
 * stdout, so `vura <command> --json | jq` and agents can parse it. Run through
 * the built CLI (`bin.js` -> `dist/`), so a stray log line anywhere on the way
 * fails it. The commands come from the usage table: a new `--json` flag is
 * covered without editing this file.
 *
 * Platform commands (`teams`, `projects`) talk to a stub API on loopback with
 * a test token and an empty HOME, so no run can reach the real Vura API with
 * a developer's saved credentials.
 *
 * Needs `pnpm build` first, like every test that runs `dist/`.
 */

import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { USAGE } from '../src/usage.js';

const BIN = fileURLToPath(new URL('../bin.js', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'vura-json-output-'));
const home = mkdtempSync(join(tmpdir(), 'vura-json-output-home-'));

/** The platform API, as far as `teams list` and `projects list` need it. */
const api: Server = createServer((req, res) => {
  const body = req.url === '/v1/teams'
    ? { data: [{ id: 't1', name: 'Acme', slug: 'acme', role: 'owner', plan: 'free' }] }
    : req.url === '/v1/projects?teamId=t1'
      ? { data: [{ id: 'p1', name: 'My App', slug: 'my-app' }] }
      : null;
  res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body ?? { error: { message: `no stub for ${req.url}` } }));
});
let env: NodeJS.ProcessEnv;

beforeAll(async () => {
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const { VURA_TOKEN: _token, VURA_API_URL: _url, VURA_PROJECT_ID: _project, ...rest } = process.env;
  env = {
    ...rest,
    HOME: home,
    USERPROFILE: home,
    VURA_TOKEN: 'tok_test',
    VURA_API_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
  };
});

afterAll(async () => {
  await new Promise((resolve) => api.close(resolve));
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

/** Run the built CLI without blocking the stub API, which shares this process. */
function run(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: options.cwd ?? root, env: options.env ?? env, timeout: 30_000 });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

const files: Record<string, string> = {
  'package.json': JSON.stringify({ type: 'module' }),
  'vura.config.js': 'export default {};\n',
  'src/pages/index.tsx': "export const page = { mode: 'static' };\nexport default function Home() { return null; }\n",
  'src/pages/blog/[slug].tsx': "export const page = { mode: 'server' };\nexport default function Post() { return null; }\n",
  'src/api/hello.ts': "export const route = { compute: { class: 'function' } };\nexport function GET() { return { ok: true }; }\n",
  'src/api/cleanup.ts': "export const route = { kind: 'task' };\nexport const schedule = '0 3 * * *';\nexport async function POST() { return {}; }\n",
};
for (const [file, content] of Object.entries(files)) {
  mkdirSync(join(root, file, '..'), { recursive: true });
  writeFileSync(join(root, file), content);
}

/** `vura routes inspect [--json]` -> ['routes', 'inspect', '--json']. */
const jsonInvocations = Object.values(USAGE)
  .filter((usage) => usage.flags.some((flag) => flag.name === '--json'))
  .flatMap((usage) => usage.usage.filter((line) => line.includes('--json')))
  .map((line) => line.split(/\s+/).slice(1).filter((word) => /^[a-z]/.test(word)).concat('--json'));

describe('--json output', () => {
  it('covers every command that takes --json', () => {
    expect(jsonInvocations.map((args) => args.join(' '))).toEqual([
      'teams list --json',
      'projects list --json',
      'manifest --json',
      'routes inspect --json',
      'runtime advise --json',
      'tasks list --json',
    ]);
  });

  it.each(jsonInvocations.map((args) => [args.join(' '), args]))('vura %s prints only JSON', async (_name, args) => {
    const result = await run(args as string[]);
    expect(result.status, result.stderr).toBe(0);
    expect(() => JSON.parse(result.stdout), result.stdout.slice(0, 200)).not.toThrow();
  });

  it('sends platform commands to the stub with the test token, never a saved one', async () => {
    const result = await run(['teams', 'list', '--json']);
    expect(result.stderr).toContain(`Using the token from VURA_TOKEN with ${env.VURA_API_URL}`);
    expect(JSON.parse(result.stdout).teams[0].slug).toBe('acme');
  });
});

describe('--json failures', () => {
  /** A failure under `--json` prints `{ error: { message } }` alone on stdout, the same text on stderr, and exits 1. */
  function expectJsonError(result: { status: number | null; stdout: string; stderr: string }, message: string | RegExp): void {
    expect(result.status, result.stderr).toBe(1);
    const parsed = JSON.parse(result.stdout) as { error: { message: string } };
    expect(Object.keys(parsed)).toEqual(['error']);
    if (typeof message === 'string') expect(parsed.error.message).toBe(message);
    else expect(parsed.error.message).toMatch(message);
    expect(result.stderr).toContain(parsed.error.message.split('\n')[0]);
  }

  it.each(jsonInvocations.map((args) => [args.join(' '), args]))('vura %s --bogus prints a JSON error', async (_name, args) => {
    const argv = args as string[];
    expectJsonError(await run([...argv, '--bogus']), `Unknown flag for vura ${argv[0]}: --bogus`);
  });

  it('an unknown command or subcommand prints a JSON error and no help', async () => {
    expectJsonError(await run(['bogus', '--json']), 'Unknown command: bogus');
    expectJsonError(await run(['routes', 'bogus', '--json']), 'Unknown subcommand for vura routes: bogus. It takes inspect.');
  });

  it('a platform command without a token prints a JSON error', async () => {
    const { VURA_TOKEN: _token, ...noToken } = env;
    for (const command of ['teams', 'projects']) {
      expectJsonError(
        await run([command, 'list', '--json'], { env: noToken }),
        'Not authenticated. Run `vura login`, set VURA_TOKEN, or pass --token <token>.',
      );
    }
  });

  it('an API error prints a JSON error', async () => {
    expectJsonError(await run(['teams', 'list', '--json'], { env: { ...env, VURA_API_URL: `${env.VURA_API_URL}/nope` } }), /no stub for \/nope\/v1\/teams/);
    expectJsonError(await run(['projects', 'list', '--team', 'missing', '--json']), 'no stub for /v1/teams/missing');
  });

  it('an error the command throws prints a JSON error', async () => {
    const broken = mkdtempSync(join(tmpdir(), 'vura-json-output-broken-'));
    try {
      writeFileSync(join(broken, 'package.json'), JSON.stringify({ type: 'module' }));
      writeFileSync(join(broken, 'vura.config.js'), 'export default {\n');
      expectJsonError(await run(['manifest', '--json'], { cwd: broken }), '[vura] Could not load vura.config.js: Unexpected end of input');
    } finally {
      rmSync(broken, { recursive: true, force: true });
    }
  });
});
