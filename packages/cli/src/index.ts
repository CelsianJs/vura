/**
 * Vura CLI
 *
 * Minimal CLI that wires together @celsian/vura-core's build pipeline
 * with project configuration and deployment providers.
 */

import { buildCommand } from './commands/build.js';
import { manifestCommand } from './commands/manifest.js';
import { deployCommand } from './commands/deploy.js';
import { devCommand } from './commands/dev.js';
import { adminCommand } from './commands/admin.js';
import { tasksCommand } from './commands/tasks.js';
import { routesCommand } from './commands/routes.js';
import { runtimeCommand } from './commands/runtime.js';
import { loginCommand } from './commands/login.js';
import { teamsCommand } from './commands/teams.js';
import { projectsCommand } from './commands/projects.js';
import { commandHelp, globalHelp, unknownFlag } from './usage.js';

const COMMANDS: Record<string, (args: string[]) => Promise<void>> = {
  build: buildCommand,
  manifest: manifestCommand,
  deploy: deployCommand,
  dev: devCommand,
  admin: adminCommand,
  tasks: tasksCommand,
  routes: routesCommand,
  runtime: runtimeCommand,
  login: loginCommand,
  teams: teamsCommand,
  projects: projectsCommand,
};

export async function run(args: string[]): Promise<void> {
  const command = args[0];

  if (!command || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  const handler = COMMANDS[command];
  if (!handler) {
    console.error(`Unknown command: ${command}`);
    printHelp();
    process.exit(1);
  }

  if (args.slice(1).some((arg) => arg === '--help' || arg === '-h')) {
    console.log(commandHelp(command));
    return;
  }

  const problem = unknownFlag(command, args.slice(1));
  if (problem) {
    console.error(`  ${problem}\n  Run \`vura ${command} --help\` for its flags.`);
    process.exit(1);
  }

  await handler(args.slice(1));
}

function printHelp(): void {
  console.log(globalHelp());
}
