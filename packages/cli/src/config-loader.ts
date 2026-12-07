/**
 * Load vura.config.js from the project root.
 *
 * Supports:
 *   - vura.config.js (JavaScript)
 *   - vura.config.mjs (ESM)
 *   - vura.config.ts (TypeScript, only when the current runtime can import it)
 *
 * Falls back to default config if no file exists.
 */

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkBodyLimit, checkPublicCacheControl, checkSecurityConfig, type VuraConfig } from '@celsian/vura-core/build';

const CONFIG_FILES = ['vura.config.js', 'vura.config.mjs', 'vura.config.ts'];

export async function loadConfig(projectRoot: string): Promise<VuraConfig> {
  const root = resolve(projectRoot);

  for (const filename of CONFIG_FILES) {
    const configPath = join(root, filename);
    if (!existsSync(configPath)) continue;

    // For .ts files, we need to use a loader or compile first.
    // For now, support .js and .mjs directly. TypeScript support
    // will come via the Vite plugin or tsx loader.
    if (filename.endsWith('.ts')) {
      let mod: { default?: unknown };
      try {
        mod = await import(pathToFileURL(configPath).href);
      } catch (error) {
        // Only a runtime that cannot import TypeScript at all falls back. A
        // config that throws, or fails to parse, stops here: building with the
        // defaults instead would drop its adapter, cache and limits silently.
        if ((error as NodeJS.ErrnoException).code !== 'ERR_UNKNOWN_FILE_EXTENSION') {
          throw new Error(`[vura] Could not load ${filename}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        }
        console.warn(`  ⚠ This Node cannot import ${filename}. Using the default config.`);
        console.warn(`    Use Node 22.18 or later, or rename it to vura.config.js.`);
        continue;
      }
      return { root, ...normalizeConfig(mod.default ?? mod) };
    }

    const mod = await import(pathToFileURL(configPath).href);
    return { root, ...normalizeConfig(mod.default ?? mod) };
  }

  // No config file found — return defaults
  return { root };
}

function normalizeConfig(raw: unknown): Partial<VuraConfig> {
  if (!raw || typeof raw !== 'object') return {};
  const config = raw as Partial<VuraConfig>;
  checkBodyLimit(config.api?.bodyLimit, 'vura.config api.bodyLimit');
  checkSecurityConfig(config.security, 'vura.config security');
  checkPublicCacheControl(config.static?.publicCacheControl, 'vura.config static.publicCacheControl');
  return config;
}
