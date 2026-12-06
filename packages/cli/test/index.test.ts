import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { deployCommand } = vi.hoisted(() => ({ deployCommand: vi.fn(async () => undefined) }));

vi.mock('../src/commands/deploy.js', () => ({ deployCommand }));

import { run } from '../src/index.js';
import { USAGE } from '../src/usage.js';

afterEach(() => {
  deployCommand.mockClear();
  vi.restoreAllMocks();
});

describe('CLI help routing', () => {
  it('prints help without executing a subcommand', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await run(['deploy', '--help']);

    expect(deployCommand).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join('\n')).toContain('vura deploy [--prod]');
  });
});

describe('vura <command> --help', () => {
  const CLI_REFERENCE = readFileSync(fileURLToPath(new URL('../../../docs-site/pages/reference/cli.md', import.meta.url)), 'utf8');

  async function helpFor(args: string[]): Promise<string> {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(args);
    const output = log.mock.calls.flat().join('\n');
    log.mockRestore();
    return output;
  }

  it.each(Object.keys(USAGE))('%s prints its own usage and flags, not the global help', async (command) => {
    for (const flag of ['--help', '-h']) {
      const output = await helpFor([command, flag]);
      expect(output).toContain(`vura ${command}: ${USAGE[command]!.summary}`);
      for (const line of USAGE[command]!.usage) expect(output).toContain(line);
      for (const { name } of USAGE[command]!.flags) expect(output).toContain(name);
      expect(output).not.toContain('Commands:');
    }
  });

  it('lists every flag the CLI reference documents for a command', () => {
    // Every `vura <command> ...` usage line in the reference's sh blocks.
    const documented = [...CLI_REFERENCE.matchAll(/```sh\n([\s\S]*?)```/g)]
      .flatMap((m) => m[1]!.split('\n'))
      .filter((line) => line.startsWith('vura '));
    expect(documented.length).toBeGreaterThan(10);
    for (const line of documented) {
      const command = line.split(' ')[1]!;
      expect(USAGE, line).toHaveProperty(command);
      for (const [flag] of line.matchAll(/--[a-z-]+/g)) {
        expect(USAGE[command]!.flags.map((f) => f.name), `${line}: ${flag}`).toContain(flag);
      }
    }
  });

  it('the global help names every command with its usage', async () => {
    const output = await helpFor(['--help']);
    for (const [command, { summary, usage }] of Object.entries(USAGE)) {
      expect(output).toContain(`${command.padEnd(10)}  ${summary}`);
      for (const line of usage) if (line !== `vura ${command}`) expect(output).toContain(line);
    }
  });
});
