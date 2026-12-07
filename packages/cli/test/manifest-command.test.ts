/**
 * `vura manifest` run outside a project prints an empty manifest. Without a
 * warning that reads as "this project has no routes", to a person or an agent.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const BIN = fileURLToPath(new URL('../bin.cjs', import.meta.url));

describe('vura manifest in a folder with no src/', () => {
  it('warns on stderr and keeps --json output parseable', () => {
    const root = mkdtempSync(join(tmpdir(), 'vura-manifest-nosrc-'));
    try {
      for (const args of [['manifest', '--json'], ['manifest']]) {
        const run = spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', timeout: 30_000, env: { ...process.env, HOME: root } });
        expect(run.status, args.join(' ')).toBe(0);
        expect(run.stderr, args.join(' ')).toContain(`No src/ folder in ${root}`);
        if (args.includes('--json')) expect(JSON.parse(run.stdout)).toMatchObject({ api: [], pages: [] });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
