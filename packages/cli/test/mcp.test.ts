/**
 * `vura mcp` speaks MCP over stdio: one real session against the built CLI
 * (`bin.cjs` -> `dist/`), the way a coding agent starts it. Every line on
 * stdout must be a JSON-RPC message, every tool must answer, and the JSON
 * tools must return what the matching `vura <command> --json` prints.
 *
 * Needs `pnpm build` first, like every test that runs `dist/`.
 */

import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSIONS, TOOLS } from '../src/commands/mcp.js';
import { USAGE } from '../src/usage.js';

const BIN = fileURLToPath(new URL('../bin.cjs', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'vura-mcp-'));

const files: Record<string, string> = {
  'package.json': JSON.stringify({ type: 'module' }),
  'vura.config.js': 'export default {};\n',
  'src/pages/index.tsx': "export const page = { mode: 'static' };\nexport default function Home() { return null; }\n",
  'src/pages/blog/[slug].tsx': "export const page = { mode: 'server' };\nexport default function Post() { return null; }\n",
  'src/api/hello.ts': "export const route = { compute: { class: 'function' } };\nexport function GET() { return { ok: true }; }\n",
  'src/api/digest.ts': "export const route = { kind: 'task' };\nexport const schedule = '0 * * * *';\nexport async function POST() { return { sent: 0 }; }\n",
};
for (const [file, content] of Object.entries(files)) {
  mkdirSync(join(root, file, '..'), { recursive: true });
  writeFileSync(join(root, file), content);
}

interface Response {
  jsonrpc: string;
  id: number | string | null;
  result?: any;
  error?: { code: number; message: string };
}

let responses: Response[] = [];
let stdoutLines: string[] = [];
let exitCode: number | null = null;

const requests: unknown[] = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'vura_manifest', arguments: {} } },
  { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'vura_routes_inspect' } },
  { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'vura_runtime_advise', arguments: {} } },
  { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'vura_help', arguments: { command: 'deploy' } } },
  { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'vura_help', arguments: {} } },
  { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'vura_help', arguments: { command: 'nope' } } },
  { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'vura_manifest', arguments: { extra: true } } },
  { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'vura_delete_everything', arguments: {} } },
  { jsonrpc: '2.0', id: 11, method: 'resources/list' },
  { jsonrpc: '2.0', id: 12, method: 'ping' },
  { id: 13, method: 'ping' },
  { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'vura_tasks_list', arguments: {} } },
];

beforeAll(async () => {
  const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stdin.write(requests.map((r) => JSON.stringify(r)).join('\n') + '\n');
  child.stdin.write('{not json\n');
  child.stdin.end();
  exitCode = await new Promise<number | null>((resolve) => child.on('close', resolve));
  stdoutLines = stdout.split('\n').filter(Boolean);
  responses = stdoutLines.map((line) => JSON.parse(line) as Response);
}, 60_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

const byId = (id: number) => responses.find((r) => r.id === id)!;
/** Command output without the generation time (`timestamp`, `generatedAt`), which differs per run. */
const withoutTimestamp = (value: Record<string, unknown>) => ({ ...value, timestamp: undefined, generatedAt: undefined });
const cliJson = (args: string[]) => {
  const run = spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', timeout: 30_000 });
  expect(run.status, run.stderr).toBe(0);
  return withoutTimestamp(JSON.parse(run.stdout));
};

describe('vura mcp', () => {
  it('writes only JSON-RPC messages to stdout and exits 0 when stdin closes', () => {
    expect(exitCode).toBe(0);
    for (const line of stdoutLines) expect(JSON.parse(line).jsonrpc).toBe('2.0');
    // One answer per request with an id, none for the notification, one parse error.
    expect(responses.map((r) => r.id).sort((a, b) => Number(a) - Number(b))).toEqual([null, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    expect(responses.find((r) => r.id === null)!.error!.code).toBe(-32700);
  });

  it('negotiates the protocol version and names itself', () => {
    const { result } = byId(1);
    expect(result.protocolVersion).toBe('2025-06-18');
    expect(PROTOCOL_VERSIONS).toContain(result.protocolVersion);
    expect(result.capabilities.tools).toBeDefined();
    expect(result.serverInfo.name).toBe('vura');
    expect(result.serverInfo.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('lists every tool with an object input schema and annotations', () => {
    const tools = byId(2).result.tools as Array<{ name: string; inputSchema: { type: string }; annotations: { readOnlyHint: boolean } }>;
    expect(tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe('object');
      expect(typeof tool.annotations.readOnlyHint).toBe('boolean');
    }
    expect(tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name)).toEqual(['vura_build']);
  });

  it('returns what `vura <command> --json` prints, as text and as structured content', () => {
    const cases: Array<[number, string[]]> = [
      [3, ['manifest', '--json']],
      [4, ['routes', 'inspect', '--json']],
      [5, ['runtime', 'advise', '--json']],
      [14, ['tasks', 'list', '--json']],
    ];
    for (const [id, args] of cases) {
      const { result } = byId(id);
      expect(result.isError, JSON.stringify(result)).toBeUndefined();
      const expected = cliJson(args);
      expect(withoutTimestamp(JSON.parse(result.content[0].text))).toEqual(expected);
      expect(withoutTimestamp(result.structuredContent)).toEqual(expected);
    }
    const manifest = byId(3).result.structuredContent;
    expect(JSON.stringify(manifest)).toContain('/blog/:slug');
  });

  it('answers vura_help from the usage table', () => {
    expect(byId(6).result.content[0].text).toContain('vura deploy');
    expect(byId(6).result.structuredContent.flags).toEqual(USAGE.deploy!.flags);
    for (const command of Object.keys(USAGE)) expect(byId(7).result.content[0].text).toContain(command);
    expect(byId(8).result.isError).toBe(true);
  });

  it('reports bad input as errors instead of running anything', () => {
    expect(byId(9).result.isError).toBe(true);
    expect(byId(9).result.content[0].text).toContain('extra');
    expect(byId(10).error!.code).toBe(-32602);
    expect(byId(11).error!.code).toBe(-32601);
    expect(byId(12).result).toEqual({});
    expect(byId(13).error!.code).toBe(-32600);
  });
});

describe('vura_build over MCP', () => {
  it('builds the project and reports a failing build as an error', async () => {
    const session = async (cwd: string) => {
      const child = spawn(process.execPath, [BIN, 'mcp'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
      child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'vura_build', arguments: {} } }) + '\n');
      await new Promise((resolve) => child.on('close', resolve));
      return (JSON.parse(stdout.trim()) as Response).result;
    };

    const ok = await session(root);
    expect(ok.isError, ok.content[0].text).toBeUndefined();

    const broken = mkdtempSync(join(tmpdir(), 'vura-mcp-broken-'));
    try {
      for (const [file, content] of Object.entries({ ...files, 'src/pages/index.tsx': 'export default function Home( {\n' })) {
        mkdirSync(join(broken, file, '..'), { recursive: true });
        writeFileSync(join(broken, file), content);
      }
      const failed = await session(broken);
      expect(failed.isError).toBe(true);
      expect(failed.content[0].text.length).toBeGreaterThan(0);
    } finally {
      rmSync(broken, { recursive: true, force: true });
    }
  }, 120_000);
});

describe('a failing --json tool over MCP', () => {
  it('reports the error once, as text, not also as the JSON the CLI prints on stdout', async () => {
    const broken = mkdtempSync(join(tmpdir(), 'vura-mcp-json-error-'));
    try {
      writeFileSync(join(broken, 'package.json'), JSON.stringify({ type: 'module' }));
      writeFileSync(join(broken, 'vura.config.js'), 'export default {\n');
      const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: broken, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
      child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'vura_manifest', arguments: {} } }) + '\n');
      await new Promise((resolve) => child.on('close', resolve));
      const result = (JSON.parse(stdout.trim()) as Response).result;
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe('✘ [vura] Could not load vura.config.js: Unexpected end of input');
      expect(result.content[0].text).not.toContain('"error"');
    } finally {
      rmSync(broken, { recursive: true, force: true });
    }
  }, 60_000);
});
