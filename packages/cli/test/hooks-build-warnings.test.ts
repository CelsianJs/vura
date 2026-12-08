/**
 * `src/api/_hooks.ts` may export any subset of the hooks; the hooks reference
 * shows one exporting only `onRequest`. `vura build` of such an app must not
 * print bundler warnings about the hooks it does not export (the generated
 * server entry used to read `_globalHooksMod.onError` and `.onResponse`
 * statically, and esbuild warned "will always be undefined" on every build).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI_BIN = fileURLToPath(new URL('../bin.cjs', import.meta.url));

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ type: 'module' }) + '\n',
  'src/api/_hooks.ts': `export const onRequest = [(req: any, reply: any) => {
  if (!req.headers.get('authorization')) return reply.status(401).json({ error: 'Unauthorized' });
}];
`,
  'src/api/item.ts': 'export const route = { kind: "serverless" };\nexport function GET() { return { ok: true }; }\n',
  'src/api/live.ts': 'export const route = { kind: "hot" };\nexport function GET() { return { ok: true }; }\n',
};

let root: string;
let result: ReturnType<typeof spawnSync>;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'vura-hooks-warnings-'));
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(fileURLToPath(new URL('../node_modules/what-framework', import.meta.url)), join(root, 'node_modules/what-framework'), 'junction');
  for (const [file, content] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  result = spawnSync(process.execPath, [CLI_BIN, 'build'], { cwd: root, encoding: 'utf8', env: { ...process.env, NODE_ENV: 'production' } });
}, 120_000);

afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

describe('vura build with an onRequest-only hooks file', () => {
  it('succeeds without bundler warnings', () => {
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const output = `${result.stdout}\n${result.stderr}`;
    expect(output).not.toMatch(/will always be undefined/);
    expect(output).not.toMatch(/▲ \[WARNING\]/);
  });
});
