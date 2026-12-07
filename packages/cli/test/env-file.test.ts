import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnvFiles, parseEnvFile } from '../src/commands/shared.js';

// The one parser behind `vura dev` loading .env files into process.env and
// `vura admin` showing them.
describe('parseEnvFile', () => {
  it('reads KEY=value lines, unquotes values and keeps any later `=` in the value', () => {
    expect(parseEnvFile('A=1\nB="two words"\nC=\'three\'\nD=x=y\nE=\n  F = spaced  \r\n')).toEqual([
      { key: 'A', value: '1' },
      { key: 'B', value: 'two words' },
      { key: 'C', value: 'three' },
      { key: 'D', value: 'x=y' },
      { key: 'E', value: '' },
      { key: 'F', value: 'spaced' },
    ]);
  });

  it('skips blank lines, comments and lines without a key or an `=`', () => {
    expect(parseEnvFile('\n# A=commented\n=novalue\nNOEQ\n   \nKEEP=yes')).toEqual([{ key: 'KEEP', value: 'yes' }]);
  });

  it('strips only a matching pair of quotes', () => {
    expect(parseEnvFile('A="open\nB=\'mixed"\nC="a"b"')).toEqual([
      { key: 'A', value: '"open' },
      { key: 'B', value: '\'mixed"' },
      { key: 'C', value: 'a"b' },
    ]);
  });
});

describe('loadEnvFiles', () => {
  it('loads .env.local over .env.{NODE_ENV} over .env, never over a variable already set', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vura-env-'));
    try {
      writeFileSync(join(root, '.env.local'), 'A=local\n');
      writeFileSync(join(root, '.env.test'), 'A=test\nB=test\n');
      writeFileSync(join(root, '.env'), 'A=base\nB=base\nC=base\nSET=base\n');
      const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', SET: 'already' };
      await loadEnvFiles(root, env);
      expect(env).toEqual({ NODE_ENV: 'test', SET: 'already', A: 'local', B: 'test', C: 'base' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('skips missing files and stops on one it cannot read', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vura-env-'));
    try {
      const env: NodeJS.ProcessEnv = { NODE_ENV: 'test' };
      await loadEnvFiles(root, env);
      expect(env).toEqual({ NODE_ENV: 'test' });
      mkdirSync(join(root, '.env'));
      await expect(loadEnvFiles(root, env)).rejects.toThrow('EISDIR');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
