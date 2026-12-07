import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { deployCommand, teamsCommand } = vi.hoisted(() => ({
  deployCommand: vi.fn(async () => undefined),
  teamsCommand: vi.fn(async () => undefined),
}));

vi.mock('../src/commands/deploy.js', () => ({ deployCommand }));
vi.mock('../src/commands/teams.js', () => ({ teamsCommand }));

import { run } from '../src/index.js';
import { USAGE, subcommandProblem, subcommands, unknownFlag } from '../src/usage.js';

afterEach(() => {
  deployCommand.mockClear();
  teamsCommand.mockClear();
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

describe('unknown flags', () => {
  function runExpectingExit(args: string[]) {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    return run(args).then(
      () => ({ exited: null as string | null, stderr: error.mock.calls.flat().join('\n'), exit }),
      (err: Error) => ({ exited: err.message, stderr: error.mock.calls.flat().join('\n'), exit }),
    );
  }

  it('exits 1 with the flag named, and runs nothing, for a flag the command does not take', async () => {
    const result = await runExpectingExit(['deploy', '--prodd']);
    expect(result.exited).toBe('exit 1');
    expect(result.stderr).toContain('Unknown flag for vura deploy: --prodd');
    expect(result.stderr).toContain('vura deploy --help');
    expect(deployCommand).not.toHaveBeenCalled();
  });

  it('says how to pass a value given with =, which no command parses', async () => {
    const result = await runExpectingExit(['deploy', '--token=abc']);
    expect(result.exited).toBe('exit 1');
    expect(result.stderr).toContain('--token abc');
    expect(deployCommand).not.toHaveBeenCalled();
  });

  it('accepts every documented flag, and skips the value after one that takes a value', async () => {
    vi.mocked(deployCommand).mockClear();
    await run(['deploy', '--prod', '--token', '--looks-like-a-flag', '--api-url', 'http://127.0.0.1:1', '--project-id', 'p1']);
    expect(vi.mocked(deployCommand).mock.calls).toEqual([[['--prod', '--token', '--looks-like-a-flag', '--api-url', 'http://127.0.0.1:1', '--project-id', 'p1']]]);
  });
});

describe('subcommands', () => {
  function runExpectingExit(args: string[]) {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    return run(args).then(
      () => ({ exited: null as string | null, stderr: error.mock.calls.flat().join('\n') }),
      (err: Error) => ({ exited: err.message, stderr: error.mock.calls.flat().join('\n') }),
    );
  }

  it('reads each command\'s subcommands from its usage lines', () => {
    expect(subcommands('teams')).toEqual(['list', 'create']);
    expect(subcommands('routes')).toEqual(['inspect']);
    expect(subcommands('tasks')).toEqual(['list', 'run']);
    expect(subcommands('dev')).toEqual([]);
    expect(subcommands('mcp' in USAGE ? 'mcp' : 'build')).toEqual([]);
  });

  it('treats a flag where the subcommand belongs as a missing subcommand', () => {
    expect(subcommandProblem('teams', ['--token', 'x'])).toBe('vura teams needs a subcommand: list or create');
    expect(subcommandProblem('teams', [])).toBe('vura teams needs a subcommand: list or create');
    expect(subcommandProblem('teams', ['lsit'])).toBe('Unknown subcommand for vura teams: lsit. It takes list or create.');
  });

  it('refuses single-dash flags a command does not take, but not a bare -', () => {
    expect(unknownFlag('build', ['-x'])).toBe('Unknown flag for vura build: -x');
    expect(unknownFlag('build', ['-'])).toBeNull();
    expect(unknownFlag('dev', ['--port', '-1'])).toBeNull();
  });

  it('accepts every subcommand the usage table lists', () => {
    for (const command of Object.keys(USAGE)) {
      for (const sub of subcommands(command)) expect(subcommandProblem(command, [sub]), `${command} ${sub}`).toBeNull();
      if (subcommands(command).length === 0) expect(subcommandProblem(command, []), command).toBeNull();
    }
  });

  it('exits 1 before loading the command, and before any login check, when the subcommand is missing', async () => {
    for (const args of [['teams'], ['teams', '--token', 'x']]) {
      const result = await runExpectingExit(args);
      expect(result.exited).toBe('exit 1');
      expect(result.stderr).toContain('vura teams needs a subcommand: list or create');
      expect(result.stderr).toContain('vura teams --help');
    }
    expect(teamsCommand).not.toHaveBeenCalled();
  });

  it('names an unknown subcommand and the ones the command takes', async () => {
    const result = await runExpectingExit(['teams', 'lsit']);
    expect(result.exited).toBe('exit 1');
    expect(result.stderr).toContain('Unknown subcommand for vura teams: lsit. It takes list or create.');
    expect(teamsCommand).not.toHaveBeenCalled();
    expect((await runExpectingExit(['routes'])).stderr).toContain('vura routes needs a subcommand: inspect');
  });

  it('runs the command for a listed subcommand', async () => {
    vi.mocked(teamsCommand).mockClear();
    await run(['teams', 'list']);
    expect(vi.mocked(teamsCommand).mock.calls).toEqual([[['list']]]);
  });
});
