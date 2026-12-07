/**
 * `vura mcp`: a Model Context Protocol server on stdin and stdout, so a coding
 * agent can ask the project for its routes and placement without scraping
 * terminal output.
 *
 * Each tool runs this same CLI as a child process with `--json` and hands back
 * what it printed. The commands keep one implementation, and nothing a command
 * logs can reach this process's stdout, which carries the protocol and nothing
 * else. Messages are newline-delimited JSON-RPC 2.0, as the MCP stdio
 * transport specifies; no SDK is needed for that.
 */

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { USAGE, commandHelp, globalHelp } from '../usage.js';

/** Protocol revisions this server speaks, newest first. */
export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const CLI_ENTRY = fileURLToPath(new URL('../../bin.cjs', import.meta.url));

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; additionalProperties: false };
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  /** The `vura` arguments this tool runs, from its validated input. */
  argv(input: Record<string, unknown>): string[];
  /** True when the command prints JSON on success. */
  json: boolean;
}

const NO_INPUT = { type: 'object' as const, properties: {}, additionalProperties: false as const };
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export const TOOLS: Tool[] = [
  {
    name: 'vura_manifest',
    title: 'Route manifest',
    description:
      "The project's route manifest as JSON: every page with its file, URL pattern and mode (static, server, client or hybrid), every API route with its methods and compute class, layouts, middleware and task routes. Same as `vura manifest --json`.",
    inputSchema: NO_INPUT,
    annotations: READ_ONLY,
    argv: () => ['manifest', '--json'],
    json: true,
  },
  {
    name: 'vura_routes_inspect',
    title: 'Runtime placement per route',
    description:
      'Where each page and API route runs (hot server, function, task) and why, as JSON. Changes nothing. Same as `vura routes inspect --json`.',
    inputSchema: NO_INPUT,
    annotations: READ_ONLY,
    argv: () => ['routes', 'inspect', '--json'],
    json: true,
  },
  {
    name: 'vura_runtime_advise',
    title: 'Runtime placement advice',
    description:
      'Recommendations for moving routes between runtimes, with the reason for each, as JSON. Changes nothing. Same as `vura runtime advise --json`.',
    inputSchema: NO_INPUT,
    annotations: READ_ONLY,
    argv: () => ['runtime', 'advise', '--json'],
    json: true,
  },
  {
    name: 'vura_tasks_list',
    title: 'Task routes',
    description:
      'The background task routes in src/api/: name, URL pattern, file and cron schedule, as JSON. Changes nothing. Same as `vura tasks list --json`.',
    inputSchema: NO_INPUT,
    annotations: READ_ONLY,
    argv: () => ['tasks', 'list', '--json'],
    json: true,
  },
  {
    name: 'vura_build',
    title: 'Production build',
    description:
      'Run `vura build`, the production build of the project into dist/. Returns the build output and whether it passed. Writes only dist/ and build caches; use it to check that a change builds.',
    inputSchema: NO_INPUT,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    argv: () => ['build'],
    json: false,
  },
  {
    name: 'vura_help',
    title: 'CLI usage',
    description:
      'Usage and flags for one `vura` command, or the list of all commands when `command` is left out. The same text as `vura <command> --help`.',
    inputSchema: {
      type: 'object',
      properties: { command: { type: 'string', enum: Object.keys(USAGE), description: 'A vura command, for example "dev" or "deploy"' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    argv: () => [],
    json: false,
  },
];

type Id = string | number | null;
interface Message {
  jsonrpc?: unknown;
  id?: Id;
  method?: unknown;
  params?: unknown;
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

function serverVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string };
  return pkg.version ?? '0.0.0';
}

/** Run `vura <argv>` in `cwd` and collect what it prints. */
function runCli(argv: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...argv], {
      cwd,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', (error) => resolve({ code: 1, stdout, stderr: stderr + String(error) }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function textResult(text: string, isError = false, structuredContent?: Record<string, unknown>) {
  return { content: [{ type: 'text', text }], ...(structuredContent ? { structuredContent } : {}), ...(isError ? { isError: true } : {}) };
}

async function callTool(params: unknown, cwd: string) {
  const { name, arguments: rawInput } = (params ?? {}) as { name?: unknown; arguments?: unknown };
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new RpcError(-32602, `Unknown tool: ${String(name)}`);
  const input = rawInput ?? {};
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new RpcError(-32602, `${tool.name} takes an object of arguments`);
  }
  const allowed = Object.keys(tool.inputSchema.properties);
  const extra = Object.keys(input).filter((key) => !allowed.includes(key));
  if (extra.length > 0) {
    return textResult(`${tool.name} does not take: ${extra.join(', ')}`, true);
  }

  if (tool.name === 'vura_help') {
    const command = (input as { command?: unknown }).command;
    if (command === undefined) return textResult(globalHelp().trim());
    if (typeof command !== 'string' || !Object.hasOwn(USAGE, command)) {
      return textResult(`Unknown command: ${String(command)}. Commands: ${Object.keys(USAGE).join(', ')}`, true);
    }
    return textResult(commandHelp(command).trim(), false, { command, ...USAGE[command] });
  }

  const run = await runCli(tool.argv(input as Record<string, unknown>), cwd);
  if (run.code !== 0) {
    // A `--json` command that fails prints its error on stderr and again as JSON on stdout; send it once.
    const output = tool.json ? [run.stderr] : [run.stdout, run.stderr];
    return textResult(output.filter(Boolean).join('\n').trim() || `vura ${tool.argv({}).join(' ')} exited ${run.code}`, true);
  }
  if (!tool.json) return textResult([run.stdout, run.stderr].filter(Boolean).join('\n').trim());
  try {
    const value: unknown = JSON.parse(run.stdout);
    const structured = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : { result: value };
    return textResult(run.stdout.trim(), false, structured);
  } catch {
    return textResult(`vura ${tool.argv({}).join(' ')} did not print JSON:\n${run.stdout}${run.stderr}`, true);
  }
}

/** The answer to one request, or undefined for a notification. */
export async function handleMessage(message: Message, cwd: string): Promise<unknown> {
  const isRequest = message.id !== undefined;
  const reply = (body: { result: unknown } | { error: { code: number; message: string } }) =>
    isRequest ? { jsonrpc: '2.0', id: message.id, ...body } : undefined;

  if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return { jsonrpc: '2.0', id: message.id ?? null, error: { code: -32600, message: 'Invalid request' } };
  }
  try {
    switch (message.method) {
      case 'initialize': {
        const requested = (message.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
        const protocolVersion = PROTOCOL_VERSIONS.includes(requested as string) ? (requested as string) : PROTOCOL_VERSIONS[0];
        return reply({
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'vura', title: 'Vura', version: serverVersion() },
            instructions:
              "Tools for the Vura project in this server's working directory. vura_manifest lists pages and API routes with their modes; vura_routes_inspect and vura_runtime_advise explain where each route runs; vura_tasks_list lists task routes; vura_build checks that the project builds; vura_help gives any vura command's flags.",
          },
        });
      }
      case 'ping':
        return reply({ result: {} });
      case 'tools/list':
        return reply({
          result: { tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations })) },
        });
      case 'tools/call':
        return reply({ result: await callTool(message.params, cwd) });
      default:
        if (message.method.startsWith('notifications/')) return undefined;
        throw new RpcError(-32601, `Method not found: ${message.method}`);
    }
  } catch (error) {
    const code = error instanceof RpcError ? error.code : -32603;
    return reply({ error: { code, message: error instanceof Error ? error.message : String(error) } });
  }
}

export async function mcpCommand(_args: string[], projectRoot?: string): Promise<void> {
  const cwd = projectRoot ?? process.cwd();
  const send = (value: unknown) => {
    if (value !== undefined) process.stdout.write(`${JSON.stringify(value)}\n`);
  };
  process.stderr.write(`  vura mcp: serving ${cwd} on stdio\n`);

  const pending = new Set<Promise<void>>();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    for (const message of messages) {
      const task = handleMessage((message ?? {}) as Message, cwd).then(send, (error: unknown) => {
        process.stderr.write(`  vura mcp: ${error instanceof Error ? error.message : String(error)}\n`);
      });
      pending.add(task);
      void task.finally(() => pending.delete(task));
    }
  }
  await Promise.all(pending);
}
