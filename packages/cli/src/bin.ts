#!/usr/bin/env node

/**
 * Vura CLI Entry Point
 *
 * Usage:
 *   vura build     — Scan routes, generate manifests, bundle for deployment
 *   vura deploy    — Explain managed deployment availability (not in OSS CLI yet)
 *   vura dev       — Start local dev server with HMR
 *   vura manifest  — Print the route manifest (debug)
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { fileURLToPath } from 'node:url';
import { printJsonError } from './command-error.js';
import { CONFIG_FILES, CONFIG_STARTUP_LOADER_FLAG } from './config-files.js';

function needsStartupLoader(args: string[]): boolean {
  if (typeof nodeModule.register === 'function' || process.features.typescript || process.execArgv.includes(CONFIG_STARTUP_LOADER_FLAG)) return false;
  if (!['build', 'manifest', 'dev', 'admin'].includes(args[0] ?? '')) return false;
  if (args.includes('--help') || args.includes('-h')) return false;
  try {
    return CONFIG_FILES.find(file => lstatSync(file, { throwIfNoEntry: false })) === 'vura.config.ts';
  } catch {
    // Let the command report the unreadable config with its usual diagnostic.
    return false;
  }
}

async function runCli(args: string[]): Promise<void> {
  if (process.execArgv.includes(CONFIG_STARTUP_LOADER_FLAG) && args[0] === '--vura-loader-cwd') {
    // Node ran user preloads again during restart. Restore the project they
    // selected on the first launch before importing the command modules.
    process.chdir(args[1]!);
    args.splice(0, 2);
    process.argv.splice(2, 2);
  }
  if (!needsStartupLoader(args)) {
    const { run } = await import('./index.js');
    return run(args);
  }

  // Node 20.0–20.5 only install ESM loaders at startup. Run the whole command
  // with the loader so adapter callbacks share the same module graph.
  const warningFilter = fileURLToPath(new URL('./config-loader-warning.cjs', import.meta.url));
  const child = spawn(process.execPath, [
    ...process.execArgv, '--require', warningFilter, CONFIG_STARTUP_LOADER_FLAG, process.argv[1]!, '--vura-loader-cwd', process.cwd(), ...args,
  ], { stdio: 'inherit' });
  const forwardInterrupt = () => child.kill('SIGINT');
  const forwardTermination = () => child.kill('SIGTERM');
  process.on('SIGINT', forwardInterrupt);
  process.on('SIGTERM', forwardTermination);
  const [code, signal] = await once(child, 'exit').finally(() => {
    process.off('SIGINT', forwardInterrupt);
    process.off('SIGTERM', forwardTermination);
  });
  process.exitCode = code ?? 1;
  if (signal) process.kill(process.pid, signal);
}

const args = process.argv.slice(2);
runCli(args).catch((err: Error) => {
  console.error(`\n  ✘ ${err.message}\n`);
  if (args.includes('--json')) printJsonError(err.message, () => process.exit(1));
  else process.exit(1);
});
