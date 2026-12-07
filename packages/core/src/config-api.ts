/**
 * `@celsian/vura-core/config`: `defineConfig` and the config types, for
 * `vura.config.js`.
 *
 * The package root also re-exports the server runtime (Celsian, JWT
 * verification, ISR), so a config that imports `defineConfig` from it makes
 * every `vura build` load about 140 modules the build never calls. This is the
 * same binding the root exports, from the same module.
 */

export { defineConfig } from './config.js';
export type { VuraConfig, VuraAdapter, ThenConfig, ThenAdapter, AdapterBuildContext } from './config.js';
