import { isBuiltin } from 'node:module';
import type { Plugin } from 'esbuild';

/**
 * All three browser builds resolve imports before tree shaking. A hybrid page may
 * read a directory in getStaticPaths even though the browser never calls it.
 * Let that page's Node imports shake out, but fail if any remain live.
 */
export function staticPathBuiltins(pages: Set<string>): Plugin {
  return {
    name: 'vura-static-path-builtins',
    setup(build) {
      build.onResolve({ filter: /^[a-z]/ }, args => {
        if (pages.has(args.importer) && isBuiltin(args.path)) {
          return { path: args.path, external: true, sideEffects: false };
        }
      });
      build.onEnd(result => {
        for (const output of Object.values(result.metafile?.outputs ?? {})) {
          const live = output.imports.find(i => i.external && isBuiltin(i.path));
          if (live) return { errors: [{ text: `[vura] Node import "${live.path}" is used in browser code. Keep it inside getStaticPaths or a loader.` }] };
        }
      });
    },
  };
}
