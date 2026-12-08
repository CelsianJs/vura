/**
 * The `vura` command: checks the command name and its flags, then loads and
 * runs that command's module.
 */

import { readFileSync } from 'node:fs';
import { commandHelp, globalHelp, subcommandProblem, unknownFlag } from './usage.js';
import { printJsonError } from './command-error.js';

type Handler = (args: string[]) => Promise<void>;

// Each command's module is imported only when that command runs, so
// `vura build` does not load the dev server, deploy or admin code, and
// `vura --help` loads none of them.
const COMMANDS: Record<string, () => Promise<Handler>> = {
  build: async () => (await import('./commands/build.js')).buildCommand,
  manifest: async () => (await import('./commands/manifest.js')).manifestCommand,
  deploy: async () => (await import('./commands/deploy.js')).deployCommand,
  dev: async () => (await import('./commands/dev.js')).devCommand,
  admin: async () => (await import('./commands/admin.js')).adminCommand,
  tasks: async () => (await import('./commands/tasks.js')).tasksCommand,
  routes: async () => (await import('./commands/routes.js')).routesCommand,
  runtime: async () => (await import('./commands/runtime.js')).runtimeCommand,
  login: async () => (await import('./commands/login.js')).loginCommand,
  teams: async () => (await import('./commands/teams.js')).teamsCommand,
  projects: async () => (await import('./commands/projects.js')).projectsCommand,
  mcp: async () => (await import('./commands/mcp.js')).mcpCommand,
};

export async function run(args: string[]): Promise<void> {
  const command = args[0];

  if (!command || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  if (command === '--version' || command === '-v') {
    printVersion();
    return;
  }

  const load = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  const json = args.includes('--json');
  if (!load) {
    console.error(`Unknown command: ${command}`);
    if (!json) printHelp();
    return exitWithError(`Unknown command: ${command}`, json);
  }

  if (args.slice(1).some((arg) => arg === '--help' || arg === '-h')) {
    console.log(commandHelp(command));
    return;
  }

  const subcommand = subcommandProblem(command, args.slice(1));
  const problem = subcommand ?? unknownFlag(command, args.slice(1));
  if (problem) {
    console.error(`  ${problem}\n  Run \`vura ${command} --help\` for its ${subcommand ? 'usage' : 'flags'}.`);
    return exitWithError(problem, json);
  }

  const handler = await load();
  await handler(args.slice(1));
}

function printHelp(): void {
  console.log(globalHelp());
}

function printVersion(): void {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string };
  console.log(`vura v${pkg.version ?? '0.0.0'}`);
}

/** Exit 1; under `--json`, once the JSON error has reached stdout. */
function exitWithError(message: string, json: boolean): void {
  if (json) printJsonError(message, () => process.exit(1));
  else process.exit(1);
}
