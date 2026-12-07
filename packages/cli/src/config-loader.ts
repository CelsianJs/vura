import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { open, realpath, rm } from 'node:fs/promises';
import * as nodeModule from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkBodyLimit, checkCacheMaxEntries, checkPublicCacheControl, checkSecurityConfig, type VuraConfig } from '@celsian/vura-core/build';
import { CONFIG_FILES } from './config-files.js';

async function importTypeScriptConfig(configPath: string): Promise<Record<string, unknown>> {
  if (typeof nodeModule.registerHooks !== 'function' && typeof nodeModule.register !== 'function') {
    return importBundledConfig(configPath);
  }

  const url = pathToFileURL(await realpath(configPath)).href;
  if (typeof nodeModule.registerHooks === 'function') {
    const { registerConfigHooks } = await import('./config-hooks.js');
    const hooks = registerConfigHooks(url);
    try {
      return await import(url);
    } finally {
      hooks.deregister();
    }
  }

  // Node 20 cannot remove an async hook. Deactivate it synchronously so it
  // delegates every subsequent resolution and load, including after errors.
  const active = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  Atomics.store(active, 0, 1);
  nodeModule.register(`./config-hooks.js?${randomUUID()}`, import.meta.url, { data: { url, active } });
  try {
    return await import(url);
  } finally {
    Atomics.store(active, 0, 0);
  }
}

// Node 20.0 through 20.5 lack programmatic loader registration.
async function importBundledConfig(configPath: string): Promise<Record<string, unknown>> {
  const { build } = await import('esbuild');
  const source = await realpath(configPath);
  const { outputFiles } = await build({
    absWorkingDir: dirname(source),
    entryPoints: [source],
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'esm',
    target: 'node20',
    logLevel: 'silent',
    write: false,
  });

  // Keep the bundle beside the config so Node resolves package imports and
  // URLs relative to the project. Unique names let concurrent commands load it.
  const output = join(dirname(source), `.vura-config-${randomUUID()}.mjs`);
  const file = await open(output, 'wx', 0o600);
  try {
    await file.writeFile(outputFiles[0]!.contents).finally(() => file.close());
    return await import(pathToFileURL(output).href);
  } finally {
    await rm(output, { force: true });
  }
}

export async function loadConfig(projectRoot: string): Promise<VuraConfig> {
  const root = resolve(projectRoot);

  for (const filename of CONFIG_FILES) {
    const configPath = join(root, filename);
    let mod: Record<string, unknown>;
    try {
      const entry = lstatSync(configPath, { throwIfNoEntry: false });
      if (!entry) continue;
      if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error('expected a file');

      mod = filename.endsWith('.ts') && !process.features.typescript
        ? await importTypeScriptConfig(configPath)
        : await import(pathToFileURL(configPath).href);
    } catch (error) {
      throw new Error(`[vura] Could not load ${filename}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    return { root, ...normalizeConfig(Object.hasOwn(mod, 'default') ? mod.default : mod, filename) };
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
