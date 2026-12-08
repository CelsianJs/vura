/**
 * Zod 4 schemas work with defineSchema and the validators. `npm install zod`
 * installs Zod 4, which types an issue path as `PropertyKey[]` (symbols
 * included), where Zod 3 used `(string | number)[]`. The repo does not depend
 * on Zod, so the type check compiles a schema with Zod 4's declared
 * `safeParse` result against the source, and the runtime check feeds a symbol
 * path segment through `validate`.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { defineSchema, validate } from '../src/validation.js';

const VALIDATION_SOURCE = resolve(fileURLToPath(new URL('../src/validation.ts', import.meta.url)));

// The shapes Zod 4.x declares for a safeParse result, trimmed to the fields
// that decide assignability.
const ZOD4_APP = `
import { defineSchema, validate, validateTaskInput } from ${JSON.stringify(VALIDATION_SOURCE.replace(/\.ts$/, '.js'))};
type Zod4Issue = { code: 'too_small' | 'invalid_type'; path: PropertyKey[]; message: string; input?: unknown };
type Zod4Error = { name: 'ZodError'; issues: Zod4Issue[]; message: string };
type Zod4Result<T> = { success: true; data: T; error?: never } | { success: false; data?: never; error: Zod4Error };
declare function zod4<T>(): { parse(data: unknown): T; safeParse(data: unknown): Zod4Result<T> };

export const schema = defineSchema({
  body: zod4<{ item: string; qty: number }>(),
  query: zod4<{ page: number }>(),
  params: zod4<{ id: string }>(),
});
const result = validate({ parsedBody: {}, query: {}, params: {} }, schema);
if (result.success) {
  const item: string = result.data!.body.item;
  const page: number = result.data!.query.page;
  const id: string = result.data!.params.id;
  void [item, page, id];
}
validateTaskInput(zod4<{ to: string }>(), { to: 'a' });
`;

function typeErrors(source: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'vura-zod4-'));
  try {
    const file = join(dir, 'app.ts');
    writeFileSync(file, source);
    const program = ts.createProgram([file], {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
    });
    return ts.getPreEmitDiagnostics(program)
      .filter((diagnostic) => diagnostic.file?.fileName === file)
      .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n').split('\n')[0]!);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Zod 4 schemas', () => {
  it('type-check with defineSchema, validate and validateTaskInput', () => {
    expect(typeErrors(ZOD4_APP)).toEqual([]);
  });

  it('still reject a schema whose safeParse is not Zod-shaped', () => {
    const wrong = ZOD4_APP.replace('export const schema', 'export const bad = defineSchema({ body: { safeParse: (d: unknown) => d } });\nexport const schema');
    expect(typeErrors(wrong)).toHaveLength(1);
  });

  it('reports a symbol path segment instead of throwing', () => {
    const key = Symbol('meta');
    const body = {
      parse: (data: unknown) => data,
      safeParse: () => ({ success: false, error: { issues: [{ path: ['items', 0, key], message: 'Invalid', code: 'custom' }] } }),
    };
    const result = validate({ parsedBody: {} }, defineSchema({ body }));
    expect(result.success).toBe(false);
    expect(result.errors).toEqual([
      { target: 'body', issues: [{ path: 'items.0.Symbol(meta)', message: 'Invalid', code: 'custom' }] },
    ]);
  });
});
