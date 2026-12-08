/**
 * The project config file names, in the order `loadConfig` tries them: the
 * first that exists wins. `vura projects create` reads the same list to decide
 * whether the current directory is a Vura project root. No imports, so the
 * platform commands can share it without loading core.
 */
export const CONFIG_FILES: readonly string[] = ['vura.config.js', 'vura.config.mjs', 'vura.config.ts'];

export function startupLoaderReady(): boolean {
  return Symbol.for('vura.config-loader') in globalThis;
}
