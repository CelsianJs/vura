/**
 * The names of server actions: the id derivation, and the scan of a module's
 * source for the functions it exports. `scanActions` in `manifest.ts` makes the
 * one list of a project's actions from both.
 */

import { maskNonCode } from '@celsian/vura-compiler';
import { join, sep } from 'node:path';

/** Directory holding a project's server actions. */
export const ACTIONS_DIR = join('src', 'actions');

/**
 * `src/actions/admin/users.ts` → `admin/users`.
 *
 * Always POSIX-separated: the id travels over the wire and appears in the
 * generated server entry, so it cannot carry a Windows backslash.
 */
export function actionModuleId(filePath: string): string {
  const normalized = filePath.split(sep).join('/');
  const withoutDir = normalized.replace(/^src\/actions\//, '');
  return withoutDir.replace(/\.(tsx?|jsx?|mts|mjs|cts|cjs)$/, '');
}

/** Space and comments. */
const GAP = /(?:\s|\/\/[^\n]*(?:\n|$)|\/\*(?:[^*]|\*(?!\/))*\*\/)*/.source;
/** A text, a pattern, a number or a constant. */
const LITERAL =
  /(?:'(?:\\[^]|[^\\'])*'|"(?:\\[^]|[^\\"])*"|`(?:\\[^]|[^\\`])*`|\/(?!\*)(?:\\.|\[(?:\\.|[^\\\]\n])*\]|[^\\[/\n])+\/\w*|(?:[-+]\s*)?(?:\d\w*(?:\.\d\w*)?|\.\d\w*)|true|false|null|undefined)(?![\w$])/.source;
/** Nothing that would go on with a value: the next statement needs no semicolon, and `as` adds a type. */
const VALUE_END = `${GAP}(?:;|$|(?!in\\b|instanceof\\b)[\\w$@])`;
const LITERAL_VALUE = new RegExp(`^${GAP}${LITERAL}(?:${GAP}[-+*/%]+${GAP}${LITERAL})*${VALUE_END}`);
const AFTER_VALUE = new RegExp(`^${VALUE_END}`);

/**
 * Whether the value that starts at `at` is plainly a literal, so that it cannot
 * be a function: a text, a number or arithmetic on them, or one object or array
 * from its first bracket to its last.
 */
function isLiteral(source: string, code: string, at: number): boolean {
  let end = at + code.slice(at).search(/\S/);
  if (code[end] !== '{' && code[end] !== '[') return LITERAL_VALUE.test(source.slice(at));
  let depth = 0;
  do {
    if ('([{'.includes(code[end]!)) depth++;
    else if (')]}'.includes(code[end]!)) depth--;
    end++;
  } while (depth > 0 && end < code.length);
  return AFTER_VALUE.test(source.slice(end));
}

/**
 * Extract the exported function names of an action module.
 *
 * Deliberately a source scan rather than an import: the manifest is built
 * before anything is bundled, and importing project modules to inspect them
 * would run application code at build time. Same policy as the API-route and
 * page scanners. So any other value counts as a function, unless it is plainly
 * a literal.
 */
export function extractActionExports(source: string): string[] {
  const code = maskNonCode(source);
  const names = new Set<string>();
  const functions = new Set<string>();
  const declare = (exported: string | undefined, name: string): void => {
    functions.add(name);
    if (exported) names.add(name);
  };
  // export async function name(   |   export function name(
  for (const [, exported, name] of code.matchAll(/(\bexport\s+)?\b(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) {
    declare(exported, name!);
  }
  // export const name = async (   |   export const name: (text: string) => void = function
  for (const match of code.matchAll(
    /(\bexport\s+)?\b(const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::(?:=>|\{(?:[^{}]|\{[^{}]*\})*\}|(?!\b(?:export|const|let|var)\b)[^=;{])*)?=(?!>)/g,
  )) {
    // A `let` may be given a function later.
    if (match[2] === 'const' && isLiteral(source, code, match.index + match[0].length)) continue;
    declare(match[1], match[3]!);
  }
  // export { name, other as name }
  for (const [, list] of code.matchAll(/\bexport\s*\{([^}]*)\}(?!\s*from\b)/g)) {
    for (const item of list!.split(',')) {
      const [, local, name = local] = /^\s*([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(item) ?? [];
      if (local && functions.has(local)) names.add(name!);
    }
  }
  names.delete('default');
  return [...names];
}
