import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeAssetSecurityHeaders } from '../src/adapter-pages.js';

// The Cloudflare adapter writes the defaults into the assets' `_headers`, the
// only way they reach files the platform serves before any Worker runs. The
// adapter's own tests reach this through core's dist/; these run the source.
const DEFAULTS: Array<[string, string]> = [
  ['x-content-type-options', 'nosniff'],
  ['referrer-policy', 'strict-origin-when-cross-origin'],
  ['x-frame-options', 'SAMEORIGIN'],
];

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vura-asset-headers-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('writeAssetSecurityHeaders (Cloudflare _headers)', () => {
  it('writes one /* rule with every default when the project has no _headers', async () => {
    const dir = scratch();
    expect(await writeAssetSecurityHeaders(dir, DEFAULTS)).toBe(join(dir, '_headers'));
    expect(readFileSync(join(dir, '_headers'), 'utf8')).toBe(
      '/*\n  x-content-type-options: nosniff\n  referrer-policy: strict-origin-when-cross-origin\n  x-frame-options: SAMEORIGIN\n',
    );
  });

  it('leaves a header the project names in any case, and starts its rule after a blank line', async () => {
    // The platform joins two rules' values for one header with a comma, so a
    // second x-frame-options would turn DENY into "DENY, SAMEORIGIN".
    const dir = scratch();
    writeFileSync(join(dir, '_headers'), '/admin/*\n  X-Frame-Options: DENY');
    await writeAssetSecurityHeaders(dir, DEFAULTS);
    expect(readFileSync(join(dir, '_headers'), 'utf8')).toBe(
      '/admin/*\n  X-Frame-Options: DENY\n\n/*\n  x-content-type-options: nosniff\n  referrer-policy: strict-origin-when-cross-origin\n',
    );
  });

  it('writes nothing when the project already names every default', async () => {
    const dir = scratch();
    const own = '/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: no-referrer\n  X-Frame-Options: DENY\n';
    writeFileSync(join(dir, '_headers'), own);
    expect(await writeAssetSecurityHeaders(dir, DEFAULTS)).toBeNull();
    expect(readFileSync(join(dir, '_headers'), 'utf8')).toBe(own);
  });
});
