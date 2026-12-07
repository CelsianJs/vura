import { lstatSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkBodyLimit, checkCacheMaxEntries, checkPublicCacheControl, checkSecurityConfig, routingOptions, type VuraConfig } from '@celsian/vura-core/build';
import { CONFIG_FILES, startupLoaderReady } from './config-files.js';

let configHooksReady: Promise<void> | undefined;

async function importTypeScriptConfig(url: string): Promise<Record<string, unknown>> {
  // One loader per process handles every selected config, including imports
  // deferred until an adapter runs. Node 20.0–20.5 install it at CLI startup.
  if (typeof nodeModule.registerHooks === 'function') {
    configHooksReady ??= import('./config-hooks.js').then(({ registerConfigHooks }) => registerConfigHooks());
    await configHooksReady;
  } else if (typeof nodeModule.register === 'function' && !configHooksReady) {
    nodeModule.register('./config-hooks.js', import.meta.url);
    configHooksReady = Promise.resolve();
  }

  try {
    return await import(url);
  } catch (error) {
    if (!configHooksReady && !startupLoaderReady() &&
        error instanceof Error && 'code' in error && error.code === 'ERR_UNKNOWN_FILE_EXTENSION') {
      throw new Error(`${error.message}. Initialize the Vura loader at startup. See the vura.config reference.`, { cause: error });
    }
    throw error;
  }
}

export async function loadConfig(projectRoot: string): Promise<VuraConfig & { root: string }> {
  const root = resolve(projectRoot);

  for (const filename of CONFIG_FILES) {
    const configPath = join(root, filename);
    let mod: Record<string, unknown>;
    try {
      const entry = lstatSync(configPath, { throwIfNoEntry: false });
      if (!entry) continue;
      if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error('expected a file');

      const url = pathToFileURL(configPath).href;
      mod = filename.endsWith('.ts') && !process.features.typescript ? await importTypeScriptConfig(url) : await import(url);
    } catch (error) {
      throw new Error(`[vura] Could not load ${filename}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    const config = normalizeConfig(Object.hasOwn(mod, 'default') ? mod.default : mod, filename);
    const projectRoot = resolve(root, config.root ?? '.');
    routingOptions(projectRoot, config, filename);
    return { ...config, root: projectRoot };
  }

  return { root };
}

function normalizeConfig(raw: unknown, filename: string): Partial<VuraConfig> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`[vura] ${filename} must export a config object.`);
  }
  const config = raw as Partial<VuraConfig>;
  checkBodyLimit(config.api?.bodyLimit, `${filename} api.bodyLimit`);
  if (config.cache?.store === undefined || config.cache.store === 'memory') {
    checkCacheMaxEntries(config.cache?.maxEntries, `${filename} cache.maxEntries`);
  }
  checkSecurityConfig(config.security, `${filename} security`);
  checkPublicCacheControl(config.static?.publicCacheControl, `${filename} static.publicCacheControl`);
  return config;
}
