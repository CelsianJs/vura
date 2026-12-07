import { describe, expect, it } from 'vitest';
import { parseEnvFile } from '../src/commands/shared.js';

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
