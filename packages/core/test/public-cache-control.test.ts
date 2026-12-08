import { describe, expect, it } from 'vitest';
import { checkPublicCacheControl } from '../src/config.js';
import { generateServerEntry } from '../src/build.js';
import type { RouteManifest } from '../src/manifest.js';

const manifest: RouteManifest = { api: [], pages: [], layouts: [], timestamp: '2026-01-01T00:00:00.000Z' };

describe('static.publicCacheControl', () => {
  it('accepts a Cache-Control value and unset', () => {
    expect(checkPublicCacheControl(undefined, 'vura.config static.publicCacheControl')).toBeUndefined();
    expect(checkPublicCacheControl('public, max-age=3600', 'vura.config static.publicCacheControl')).toBe('public, max-age=3600');
  });

  it.each([[''], ['  '], [3600], [false], ['public\r\nset-cookie: a=b'], ['public\nset-cookie: a=b'], ['public\r'], ['public\0']])('rejects %j naming the key', (value) => {
    expect(() => checkPublicCacheControl(value, 'vura.config static.publicCacheControl'))
      .toThrow(/\[vura\] vura\.config static\.publicCacheControl must be a non-empty single-line Cache-Control value/);
  });

  it('is threaded into the generated server entry, and checked there', () => {
    expect(generateServerEntry(manifest, '/tmp', null, undefined, undefined, undefined, 'public, max-age=600'))
      .toContain('  publicCacheControl: "public, max-age=600",');
    expect(generateServerEntry(manifest, '/tmp')).not.toContain('publicCacheControl');
    expect(() => generateServerEntry(manifest, '/tmp', null, undefined, undefined, undefined, 42 as never))
      .toThrow(/static\.publicCacheControl/);
  });
});
