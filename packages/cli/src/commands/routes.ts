import { buildManifest } from '@celsian/vura-core';
import { inspectRuntime } from './runtime-profile.js';
import { plural } from '../plural.js';
import { commandError } from '../command-error.js';
import { loadConfig } from '../config-loader.js';

export async function routesCommand(args: string[], projectRoot?: string): Promise<void> {
  const subcommand = args[0];

  if (subcommand !== 'inspect') {
    commandError([`Unknown subcommand: vura routes ${subcommand ?? ''}`, 'Usage: vura routes inspect [--json]'], args.includes('--json'));
    return;
  }

  const config = await loadConfig(projectRoot ?? process.cwd());
  const manifest = await buildManifest(config.root, config);
  const inspection = inspectRuntime(manifest);

  if (args.includes('--json')) {
    console.log(JSON.stringify(inspection, null, 2));
    return;
  }

  console.log('\n  Runtime routes:\n');
  for (const route of inspection.routes) {
    const methods = route.methods ? ` ${route.methods.join(',')}` : '';
    const schedule = route.schedule ? ` cron:${route.schedule}` : '';
    console.log(`    ${route.effectiveProfile.padEnd(10)} ${route.type.padEnd(4)}${methods.padEnd(10)} ${route.pattern}${schedule}`);
  }
  console.log();
  console.log(`  Total: ${plural(inspection.routes.length, 'runtime entry', 'runtime entries')}`);
}
