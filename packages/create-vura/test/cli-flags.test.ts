import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const BIN = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version as string;

describe('create-vura CLI flags', () => {
  it('prints the package version for --version and -v', () => {
    for (const flag of ['--version', '-v']) {
      const res = spawnSync(process.execPath, [BIN, flag], { encoding: 'utf8' });
      expect(res.status).toBe(0);
      expect(res.stdout.trim()).toBe(`create-vura v${pkgVersion}`);
    }
  });

  it('exits 1 and names an unknown flag instead of ignoring it', () => {
    const res = spawnSync(process.execPath, [BIN, 'my-app', '--bogus-flag', '--dry-run'], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Unknown flag: --bogus-flag');
  });
});
