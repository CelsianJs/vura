/**
 * What each `vura` command takes, printed by `vura --help` and
 * `vura <command> --help`. Each command parses its own arguments; this table
 * has to list the same flags.
 */

export interface Flag {
  name: string;
  /** Placeholder for the value that follows the flag, if it takes one. */
  value?: string;
  description: string;
}

export interface CommandUsage {
  summary: string;
  usage: string[];
  flags: Flag[];
}

const TOKEN: Flag = { name: '--token', value: '<token>', description: 'API token (else VURA_TOKEN, else the one `vura login` saved)' };
const API_URL: Flag = { name: '--api-url', value: '<url>', description: 'API base URL (else VURA_API_URL, else https://api.vura.io)' };
const LIST_JSON: Flag = { name: '--json', description: 'With list: print JSON instead of a table' };

export const USAGE: Record<string, CommandUsage> = {
  dev: {
    summary: 'Start the local development server',
    usage: ['vura dev [--port <n>] [--host <addr>]'],
    flags: [
      { name: '--port', value: '<n>', description: 'Port to listen on (default 3000)' },
      { name: '--host', value: '<addr>', description: 'Host to bind (default 127.0.0.1; 0.0.0.0 exposes it on the network)' },
    ],
  },
  build: {
    summary: 'Build the project into dist/ for production',
    usage: ['vura build [--worker-pages-only]'],
    flags: [{ name: '--worker-pages-only', description: 'Build only server pages for a Worker. Refuse routes needing a Node server.' }],
  },
  login: {
    summary: 'Authenticate against the Vura Platform',
    usage: ['vura login [--token <token>]'],
    flags: [{ ...TOKEN, description: 'Verify and save this token instead of prompting' }, API_URL],
  },
  teams: {
    summary: 'Manage Vura Platform teams',
    usage: ['vura teams list [--json]', 'vura teams create <name> [--slug <slug>]'],
    flags: [{ name: '--slug', value: '<slug>', description: 'URL slug for the new team' }, LIST_JSON, TOKEN, API_URL],
  },
  projects: {
    summary: 'Manage Vura Platform projects',
    usage: ['vura projects list [--team <id-or-slug>] [--json]', 'vura projects create <name> [--team <id-or-slug>]'],
    flags: [{ name: '--team', value: '<id-or-slug>', description: "Team to work in (else the caller's only team)" }, LIST_JSON, TOKEN, API_URL],
  },
  deploy: {
    summary: 'Deploy the built project to the Vura Platform (beta)',
    usage: ['vura deploy [--prod] [--token <token>] [--api-url <url>] [--project-id <id>]'],
    flags: [
      { name: '--prod', description: 'Deploy to production instead of a preview' },
      { name: '--production', description: 'Same as --prod' },
      TOKEN,
      API_URL,
      { name: '--project-id', value: '<id>', description: 'Project id (else VURA_PROJECT_ID, else .vura/project.json)' },
    ],
  },
  admin: {
    summary: 'Launch the local admin dashboard',
    usage: ['vura admin [--port <n>] [--host <addr>]'],
    flags: [
      { name: '--port', value: '<n>', description: 'Port to listen on (default 4000)' },
      { name: '--host', value: '<addr>', description: 'Loopback host to bind (default 127.0.0.1)' },
    ],
  },
  manifest: {
    summary: 'Print the route manifest (debug)',
    usage: ['vura manifest [--json]'],
    flags: [{ name: '--json', description: 'Print the manifest as JSON instead of a table' }],
  },
  routes: {
    summary: 'Inspect runtime placement without mutating infrastructure',
    usage: ['vura routes inspect [--json]'],
    flags: [{ name: '--json', description: 'Print JSON instead of a table' }],
  },
  runtime: {
    summary: 'Explain runtime placement recommendations',
    usage: ['vura runtime advise [--json]'],
    flags: [{ name: '--json', description: 'Print JSON instead of a table' }],
  },
  mcp: {
    summary: 'Serve the project to coding agents over MCP (stdio)',
    usage: ['vura mcp'],
    flags: [],
  },
  tasks: {
    summary: 'List and run task routes',
    usage: ['vura tasks list [--json]', "vura tasks run <name> [--input '<json>']"],
    flags: [LIST_JSON, { name: '--input', value: '<json>', description: 'JSON passed to the handler as ctx.input' }],
  },
};

const HELP_FLAG = '--help, -h';

/** `vura <command> --help`. */
export function commandHelp(command: string): string {
  const { summary, usage, flags } = USAGE[command]!;
  const rows = [...flags.map((f) => [f.value ? `${f.name} ${f.value}` : f.name, f.description]), [HELP_FLAG, 'Show this help']];
  const width = Math.max(...rows.map(([left]) => left!.length));
  return `
  vura ${command}: ${summary}

  Usage:
${usage.map((line) => `    ${line}`).join('\n')}

  Flags:
${rows.map(([left, right]) => `    ${left!.padEnd(width)}  ${right}`).join('\n')}
`;
}

/** `vura --help`. */
export function globalHelp(): string {
  const lines = Object.entries(USAGE).flatMap(([name, { summary, usage }]) => [
    `    ${name.padEnd(10)}  ${summary}`,
    ...(usage.length > 1 || usage[0] !== `vura ${name}` ? usage.map((line) => `                  ${line}`) : []),
  ]);
  return `
  vura: the Vura CLI

  Commands:
${lines.join('\n')}

  Options:
    ${HELP_FLAG}     Show help. \`vura <command> --help\` shows that command's flags.
    --version, -v  Show CLI version.
`;
}

/**
 * The first argument starting with `-` that `command` does not take, as an
 * error message, or null. The value after a flag that takes one is skipped,
 * whatever it looks like.
 */
export function unknownFlag(command: string, args: string[]): string | null {
  const flags = USAGE[command]!.flags;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('-') || arg === '-') continue;
    const flag = flags.find((f) => f.name === arg);
    if (flag) {
      if (flag.value) i++;
      continue;
    }
    const [name, value] = [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)];
    if (arg.includes('=') && flags.some((f) => f.name === name && f.value)) {
      return `vura ${command} takes ${name} and its value as two arguments: ${name} ${value}`;
    }
    return `Unknown flag for vura ${command}: ${arg}`;
  }
  return null;
}

/** The subcommands a command's usage lines name (`vura teams list` -> list), in order. */
export function subcommands(command: string): string[] {
  const words = USAGE[command]!.usage.map((line) => line.split(/\s+/)[2] ?? '');
  return [...new Set(words.filter((word) => /^[a-z][a-z-]*$/.test(word)))];
}

/**
 * For a command that takes subcommands, an error message when `args` names
 * none or one it does not have, or null. Checked before the command loads, so
 * `vura teams` says what it takes instead of asking for a login first.
 */
export function subcommandProblem(command: string, args: string[]): string | null {
  const names = subcommands(command);
  if (names.length === 0) return null;
  const given = args[0];
  const choices = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`;
  if (given === undefined || given.startsWith('-')) return `vura ${command} needs a subcommand: ${choices}`;
  if (!names.includes(given)) return `Unknown subcommand for vura ${command}: ${given}. It takes ${choices}.`;
  return null;
}
