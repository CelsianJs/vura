/**
 * Vura CLI
 *
 * Minimal CLI that wires together @celsian/vura-core's build pipeline
 * with project configuration and deployment providers.
 */

import { commandHelp, globalHelp, subcommandProblem, unknownFlag } from './usage.js';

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

  const load = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!load) {
    console.error(`Unknown command: ${command}`);
    printHelp();
    process.exit(1);
  }

  if (args.slice(1).some((arg) => arg === '--help' || arg === '-h')) {
    console.log(commandHelp(command));
    return;
  }

  const subcommand = subcommandProblem(command, args.slice(1));
  const problem = subcommand ?? unknownFlag(command, args.slice(1));
  if (problem) {
    console.error(`  ${problem}\n  Run \`vura ${command} --help\` for its ${subcommand ? 'usage' : 'flags'}.`);
    process.exit(1);
  }

  const handler = await load();
  await handler(args.slice(1));
}

function printHelp(): void {
  console.log(globalHelp());
}
