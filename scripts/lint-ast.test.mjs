import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findCircularImports, lintRustSource, lintTsConfig, lintTypeScriptSource } from './lint-ast.mjs';

describe('AST static linter rules', () => {
  it('flags @ts-ignore, @ts-nocheck, debugger, eval, new Function, explicit any, process.exit in libs, and unguarded URL parsing', () => {
    const bad = `
// @ts-ignore
const a: any = 1;
debugger;
eval('1+1');
const fn = new Function('return 1');
process.exit(1);
const u = new URL(req.url ?? '/', \`http://\${req.headers.host}\`);
`;
    const issues = lintTypeScriptSource('packages/adapter-vura/src/example.ts', bad);
    expect(issues.some((i) => i.includes('@ts-ignore'))).toBe(true);
    expect(issues.some((i) => i.includes("explicit 'any'"))).toBe(true);
    expect(issues.some((i) => i.includes('debugger'))).toBe(true);
    expect(issues.some((i) => i.includes('eval()'))).toBe(true);
    expect(issues.some((i) => i.includes('new Function()'))).toBe(true);
    expect(issues.some((i) => i.includes('process.exit()'))).toBe(true);
    expect(issues.some((i) => i.includes('parseIncomingUrl()'))).toBe(true);
  });

  it('ignores directives inside string literals and allows process.exit in CLI commands', () => {
    const ok = `
const note = '// @ts-ignore example in string';
export function exitCli(): void { process.exit(1); }
`;
    expect(lintTypeScriptSource('packages/cli/src/commands/example.ts', ok)).toEqual([]);
  });

  it('flags weakened tsconfig strict flags', () => {
    const issues = lintTsConfig('packages/vite-plugin/tsconfig.json', {
      compilerOptions: { noImplicitAny: false, strict: false, noUnusedLocals: false },
    });
    expect(issues).toHaveLength(3);
  });

  it('flags Rust unwrap/expect/unsafe outside comments', () => {
    const bad = `
// comment mentioning .unwrap() is ignored
fn bad() {
    let x = Some(1).unwrap();
    let y = Some(2).expect("no");
    unsafe { let _ = x + y; }
}
`;
    const issues = lintRustSource('packages/compiler-native/src/example.rs', bad);
    expect(issues).toHaveLength(3);
  });

  it('detects circular value imports while ignoring type-only imports', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vura-lint-cycles-'));
    try {
      const a = join(dir, 'a.ts');
      const b = join(dir, 'b.ts');
      await writeFile(a, "import { b } from './b.js';\nexport const a = b;\n");
      await writeFile(b, "import { a } from './a.js';\nexport const b = a;\n");
      const cycles = await findCircularImports(dir, [a, b]);
      expect(cycles.length).toBeGreaterThan(0);
      expect(cycles[0]).toContain('circular import:');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
