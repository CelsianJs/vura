/**
 * Every command whose help lists `--json` prints JSON and nothing else on
 * stdout, so `vura <command> --json | jq` and agents can parse it. Run through
 * the built CLI (`bin.js` -> `dist/`), so a stray log line anywhere on the way
 * fails it. The commands come from the usage table: a new `--json` flag is
 * covered without editing this file.
 *
 * Needs `pnpm build` first, like every test that runs `dist/`.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { USAGE } from '../src/usage.js';

const BIN = fileURLToPath(new URL('../bin.js', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'vura-json-output-'));

afterAll(() => rmSync(root, { recursive: true, force: true }));

const files: Record<string, string> = {
  'package.json': JSON.stringify({ type: 'module' }),
  'vura.config.js': 'export default {};\n',
  'src/pages/index.tsx': "export const page = { mode: 'static' };\nexport default function Home() { return null; }\n",
  'src/pages/blog/[slug].tsx': "export const page = { mode: 'server' };\nexport default function Post() { return null; }\n",
  'src/api/hello.ts': "export const route = { compute: { class: 'function' } };\nexport function GET() { return { ok: true }; }\n",
  'src/api/cleanup.ts': "export const route = { kind: 'task' };\nexport const schedule = '0 3 * * *';\nexport async function POST() { return {}; }\n",
};
for (const [file, content] of Object.entries(files)) {
  mkdirSync(join(root, file, '..'), { recursive: true });
  writeFileSync(join(root, file), content);
}

/** `vura routes inspect [--json]` -> ['routes', 'inspect', '--json']. */
const jsonInvocations = Object.values(USAGE)
  .filter((usage) => usage.flags.some((flag) => flag.name === '--json'))
  .flatMap((usage) => usage.usage.filter((line) => line.includes('--json')))
  .map((line) => line.split(/\s+/).slice(1).filter((word) => /^[a-z]/.test(word)).concat('--json'));

describe('--json output', () => {
  it('covers every command that takes --json', () => {
    expect(jsonInvocations.map((args) => args.join(' '))).toEqual(['manifest --json', 'routes inspect --json', 'runtime advise --json']);
  });

  it.each(jsonInvocations.map((args) => [args.join(' '), args]))('vura %s prints only JSON', (_name, args) => {
    const run = spawnSync(process.execPath, [BIN, ...(args as string[])], { cwd: root, encoding: 'utf8', timeout: 30_000 });
    expect(run.status, run.stderr).toBe(0);
    expect(() => JSON.parse(run.stdout), run.stdout.slice(0, 200)).not.toThrow();
  });
});
