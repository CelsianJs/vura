/**
 * The public types carry the Vura name. Every pre-rename `Then*` name stays
 * exported from each entry point that had it, as a deprecated alias of the
 * same type (for `thenPlugin`, the same function), so apps and adapters
 * written against the old names keep compiling.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterAll, describe, expect, it } from 'vitest';
import defaultPlugin, { thenPlugin, vuraPlugin } from '../packages/vite-plugin/src/index.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// Each entry point that exported an old name, mapped old name -> new name.
const ALIASES: Record<string, Record<string, string>> = {
  'packages/core/src/index.ts': {
    ThenConfig: 'VuraConfig',
    ThenAdapter: 'VuraAdapter',
    ThenRequest: 'VuraRequest',
    ThenReply: 'VuraReply',
    ThenHandler: 'VuraHandler',
  },
  'packages/core/src/config-api.ts': { ThenConfig: 'VuraConfig', ThenAdapter: 'VuraAdapter' },
  'packages/core/src/build-api.ts': { ThenConfig: 'VuraConfig' },
  'packages/vite-plugin/src/index.ts': { ThenPluginOptions: 'VuraPluginOptions', thenPlugin: 'vuraPlugin' },
};

const entries = Object.entries(ALIASES).map(([file, names], index) => ({
  file: resolve(ROOT, file),
  namespace: `m${index}`,
  names: Object.entries(names),
}));

/** Assigning `true` fails to compile unless the two types are identical. */
function aliasCheckSource(): string {
  const lines = ['type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;'];
  for (const { file, namespace, names } of entries) {
    lines.push(`import type * as ${namespace} from ${JSON.stringify(file.replace(/\.ts$/, '.js'))};`);
    for (const [oldName, newName] of names) {
      const ref = (name: string) => (/^[a-z]/.test(name) ? `typeof ${namespace}.${name}` : `${namespace}.${name}`);
      lines.push(`export const ${namespace}_${oldName}: Same<${ref(oldName)}, ${ref(newName)}> = true;`);
    }
  }
  return lines.join('\n');
}

const dir = mkdtempSync(join(tmpdir(), 'vura-names-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const COMPILER_OPTIONS: ts.CompilerOptions = {
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
};
let compiled = 0;
let previous: ts.Program | undefined;

function compile(source: string) {
  const file = join(dir, `check-${compiled++}.ts`);
  writeFileSync(file, source);
  // Reusing the previous program skips re-parsing the unchanged sources.
  const program = ts.createProgram([file], COMPILER_OPTIONS, undefined, previous);
  previous = program;
  const sourceFile = program.getSourceFile(file)!;
  const errors = [...program.getSyntacticDiagnostics(sourceFile), ...program.getSemanticDiagnostics(sourceFile)]
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n').split('\n')[0]!);
  return { program, errors };
}

/** The `@deprecated` text of `name` as exported from `file`, or undefined. */
function deprecation(program: ts.Program, file: string, name: string): string | undefined {
  const checker = program.getTypeChecker();
  const moduleSymbol = checker.getSymbolAtLocation(program.getSourceFile(file)!)!;
  let symbol = checker.getExportsOfModule(moduleSymbol).find((s) => s.name === name);
  if (!symbol) throw new Error(`${name} is not exported from ${file}`);
  if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const tag = symbol.getJsDocTags(checker).find((t) => t.name === 'deprecated');
  return tag ? ts.displayPartsToString(tag.text) : undefined;
}

describe('Vura public names', () => {
  const source = aliasCheckSource();
  const { program, errors } = compile(source);

  it('exports every old name as the same type as its new name', () => {
    expect(errors).toEqual([]);
  });

  it('fails to compile when an old name is missing or is a different type', () => {
    const missing = compile(source.replace('m0.ThenReply,', 'm0.ThenResponse,'));
    expect(missing.errors).toContainEqual(expect.stringContaining("has no exported member 'ThenResponse'"));
    const different = compile(source.replace('Same<m0.ThenRequest, m0.VuraRequest>', 'Same<m0.ThenRequest, m0.VuraReply>'));
    expect(different.errors).toEqual([expect.stringContaining('not assignable')]);
  });

  it('marks each old name @deprecated, naming its replacement', () => {
    for (const { file, names } of entries) {
      for (const [oldName, newName] of names) {
        expect(deprecation(program, file, oldName), `${oldName} in ${file}`).toContain(`\`${newName}\``);
        expect(deprecation(program, file, newName), `${newName} in ${file}`).toBeUndefined();
      }
    }
  });

  it('keeps thenPlugin and the default export as the vuraPlugin function', () => {
    expect(thenPlugin).toBe(vuraPlugin);
    expect(defaultPlugin).toBe(vuraPlugin);
  });
});
