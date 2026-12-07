import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { fileURLToPath } from 'node:url';
import { printJsonError } from './command-error.js';
import { CONFIG_FILES, startupLoaderReady } from './config-files.js';

function needsStartupLoader(args: string[]): boolean {
  if (typeof nodeModule.register === 'function' || process.features.typescript || startupLoaderReady()) return false;
  if (!['build', 'manifest', 'dev', 'admin', 'tasks', 'routes', 'runtime'].includes(args[0] ?? '')) return false;
  if (args.includes('--help') || args.includes('-h')) return false;
  try {
    return CONFIG_FILES.find(file => lstatSync(file, { throwIfNoEntry: false })) === 'vura.config.ts';
  } catch {
    // Let the command report the unreadable config with its usual diagnostic.
    return false;
  }
}

async function dispatch(args: string[], hasStartupHooks: boolean): Promise<void> {
  if (!needsStartupLoader(args)) {
    const { run } = await import('./index.js');
    return run(args);
  }
  if (hasStartupHooks) {
    throw new Error('Node startup hooks prevent a safe restart. Start Node with --experimental-loader pointing to @celsian/vura-cli/dist/config-hooks.js. See the vura.config reference.');
  }

  // Node 20.0–20.5 only install ESM loaders at startup. Run the whole command
  // with the loader so adapter callbacks share the same module graph.
  const warningFilter = fileURLToPath(new URL('./config-loader-warning.cjs', import.meta.url));
  const loader = new URL('./config-hooks.js', import.meta.url);
  const child = spawn(process.execPath, [
    ...process.execArgv, '--require', warningFilter, `--experimental-loader=${loader.href}`, process.argv[1]!, ...args,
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

export async function runCli(hasStartupHooks: boolean): Promise<void> {
  const args = process.argv.slice(2);
  try {
    await dispatch(args, hasStartupHooks);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`\n  ✘ ${message}\n`);
    if (args.includes('--json')) printJsonError(message, () => process.exit(1));
    else process.exit(1);
  }
}
