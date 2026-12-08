/**
 * Generated browser entries, shared by `vura build` and `vura dev`.
 *
 * Each client or hybrid page is bundled from a generated wrapper
 * (generateClientPageEntry) that has no file of its own, so a plugin serves
 * it. All wrappers go through one esbuild call. Without `splitting` every
 * entry still becomes its own self-contained bundle, as one call per page
 * produced.
 *
 * The wrapper's module path is `<page dir>/__vura-client-entry__.js`, which is
 * what the stdin entry of a per-page call was called, so esbuild prints the
 * same path comment into the bundle. Two pages in one directory would share
 * that path, so each carries a `?<n>` suffix to stay a distinct module;
 * `clientEntryText` removes it from the comment again, so the bundle bytes do
 * not depend on how the call was batched.
 */
import { join, relative, resolve } from 'node:path';
import type { Plugin } from 'esbuild';

/** The module name of a generated browser entry, as esbuild prints it into the bundle. */
export const CLIENT_ENTRY_FILENAME = '__vura-client-entry__.js';

export interface ClientEntry {
  /** The page's directory: the wrapper's imports are relative to it. */
  resolveDir: string;
  contents: string;
}

/**
 * Import specifiers for a page's layout chain, relative to the page's own
 * directory (the resolveDir the generated browser entry is bundled with).
 */
export function layoutSpecifiers(page: { filePath: string; layouts?: string[] }, projectRoot: string): string[] {
  const pageDir = resolve(projectRoot, page.filePath, '..');
  return (page.layouts ?? []).map((layoutPath) => {
    const rel = relative(pageDir, resolve(projectRoot, layoutPath)).replace(/\\/g, '/');
    return rel.startsWith('.') ? rel : `./${rel}`;
  });
}

/** The esbuild entry point for `entries[index]`. */
export const clientEntryPoint = (index: number): string => `vura-client-entry:${index}`;

export function clientEntriesPlugin(entries: readonly ClientEntry[]): Plugin {
  return {
    name: 'vura-client-entries',
    setup(build) {
      build.onResolve({ filter: /^vura-client-entry:\d+$/ }, (args) => {
        const index = Number(args.path.slice('vura-client-entry:'.length));
        return {
          path: join(entries[index]!.resolveDir, CLIENT_ENTRY_FILENAME),
          suffix: `?${index}`,
          pluginData: { vuraClientEntry: index },
        };
      });
      build.onLoad({ filter: /__vura-client-entry__\.js$/ }, (args) => {
        const index = args.pluginData?.vuraClientEntry;
        if (typeof index !== 'number') return undefined;
        return { contents: entries[index]!.contents, resolveDir: entries[index]!.resolveDir, loader: 'js' };
      });
    },
  };
}

/** The bundle text of `entries[index]` with its batching suffix removed. */
export function clientEntryText(text: string, index: number): string {
  return text.replace(`${CLIENT_ENTRY_FILENAME}?${index}\n`, `${CLIENT_ENTRY_FILENAME}\n`);
}

/** Avoid UTF-16 decode/re-encode when minified bundles omit the batching suffix comment. */
export function clientEntryBuffer(contents: Uint8Array, index: number): Buffer {
  const buf = Buffer.from(contents.buffer, contents.byteOffset, contents.byteLength);
  return buf.includes(`${CLIENT_ENTRY_FILENAME}?${index}\n`)
    ? Buffer.from(clientEntryText(buf.toString('utf8'), index), 'utf8')
    : buf;
}
