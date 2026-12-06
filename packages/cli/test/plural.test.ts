import { describe, expect, it } from 'vitest';
import { plural } from '../src/plural.js';

describe('plural', () => {
  it('uses the singular for exactly one and the plural otherwise', () => {
    expect(plural(1, 'page')).toBe('1 page');
    expect(plural(0, 'page')).toBe('0 pages');
    expect(plural(2, 'page')).toBe('2 pages');
    expect(plural(1, 'task entry', 'task entries')).toBe('1 task entry');
    expect(plural(3, 'task entry', 'task entries')).toBe('3 task entries');
  });
});
