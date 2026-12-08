/**
 * `vura mcp`'s JSON-RPC handling, in process. mcp.test.ts drives the built
 * server over stdio the way an agent does; these cases call `handleMessage`
 * from source, so a change to the protocol rules fails here without a build.
 * None of them reaches a tool that runs the CLI.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { handleMessage, PROTOCOL_VERSIONS, TOOLS } from '../src/commands/mcp.js';

const cwd = mkdtempSync(join(tmpdir(), 'vura-mcp-protocol-'));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

type Reply = { jsonrpc: string; id: unknown; result?: any; error?: { code: number; message: string } };
const send = (message: Record<string, unknown>) => handleMessage(message, cwd) as Promise<Reply | undefined>;
const call = (name: string, args?: unknown) =>
  send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, ...(args === undefined ? {} : { arguments: args }) } });

describe('vura mcp protocol', () => {
  it('answers a supported older protocol version with that version, and an unknown one with the newest', async () => {
    const older = PROTOCOL_VERSIONS[PROTOCOL_VERSIONS.length - 1]!;
    expect(PROTOCOL_VERSIONS[0]).not.toBe(older);
    expect((await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: older } }))!.result.protocolVersion).toBe(older);
    expect((await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } }))!.result.protocolVersion).toBe(PROTOCOL_VERSIONS[0]);
  });

  it('marks every tool but vura_build read-only and non-destructive', async () => {
    const { tools } = (await send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))!.result as { tools: typeof TOOLS };
    for (const tool of tools) {
      expect(tool.annotations.readOnlyHint, tool.name).toBe(tool.name !== 'vura_build');
      expect(tool.annotations.destructiveHint, tool.name).toBe(false);
    }
  });

  it('uses the JSON-RPC error codes: -32600 invalid request, -32601 unknown method, -32602 bad params', async () => {
    expect(await send({ id: 7, method: 'ping' })).toEqual({ jsonrpc: '2.0', id: 7, error: { code: -32600, message: 'Invalid request' } });
    expect((await send({ jsonrpc: '2.0', id: 1, method: 'resources/list' }))!.error!.code).toBe(-32601);
    expect((await call('vura_delete_everything', {}))!.error).toEqual({ code: -32602, message: 'Unknown tool: vura_delete_everything' });
    expect((await call('vura_manifest', ['--json']))!.error).toEqual({ code: -32602, message: 'vura_manifest takes an object of arguments' });
    expect(await send({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
  });

  it('refuses a single argument a tool does not take, before running anything', async () => {
    const { result } = (await call('vura_manifest', { extra: true }))!;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('vura_manifest does not take: extra');
  });

  it('vura_help refuses names that exist only on Object.prototype', async () => {
    for (const command of ['toString', 'constructor', '__proto__']) {
      const { result } = (await call('vura_help', { command }))!;
      expect(result.isError, command).toBe(true);
      expect(result.content[0].text, command).toMatch(new RegExp(`^Unknown command: ${command}\\.`));
    }
    const help = (await call('vura_help', { command: 'dev' }))!.result;
    expect(help.isError).toBeUndefined();
    expect(help.structuredContent.command).toBe('dev');
  });
});
