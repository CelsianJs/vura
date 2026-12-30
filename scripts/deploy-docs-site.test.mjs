import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { foldRedirects, vuraConfig } from './deploy-docs-site.mjs';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const vercel = JSON.parse(readFileSync(join(REPO_ROOT, 'docs-site', 'vercel.json'), 'utf8'));
const { versions } = JSON.parse(readFileSync(join(REPO_ROOT, 'docs-site', 'versions.json'), 'utf8'));

const to = (source, destination, permanent = false) => ({ source, destination, permanent });

describe('foldRedirects', () => {
  it('keeps one rule for a version that vercel.json names four times', () => {
    const kept = to('/v/1.2.3/:path*', '/v/1.2/:path*');
    expect(foldRedirects([
      to('/v/1.2.3', '/v/1.2/'),
      to('/v/1.2.3/', '/v/1.2/'),
      kept,
      to('/v/1.2.3/:path*/', '/v/1.2/:path*'),
    ])).toEqual([kept]);
  });

  it('keeps a rule that sends its address somewhere else, or for good', () => {
    const rules = [
      to('/docs', '/ladder/0-create'),
      to('/docs/', '/ladder/0-create'),
      to('/docs/:path*', '/reference/:path*'),
      to('/old', '/new/', true),
      to('/old/:path*', '/new/:path*'),
      to('/a/:path*', '/b/:path*'),
      to('/a/:path*/', '/c/:path*'),
    ];
    expect(foldRedirects(rules)).toEqual(rules);
  });
});

describe('vuraConfig', () => {
  const { headers, redirects } = vuraConfig(vercel);

  it('fits what Vura takes, with room for more versions', () => {
    expect(redirects.length).toBeLessThanOrEqual(45);
    expect(headers).toEqual([{ source: '/(.*)', headers: expect.objectContaining({ 'Strict-Transport-Security': 'max-age=63072000' }) }]);
  });

  it('still sends every published version and the short addresses on', () => {
    const sources = redirects.map(({ source }) => source);
    expect(sources).toEqual(expect.arrayContaining(versions.map(({ exact }) => `/v/${exact}/:path*`)));
    expect(sources).toEqual(expect.arrayContaining(['/login', '/login/', '/docs', '/docs/', '/docs/:path*', '/v/latest/:path*']));
    expect(sources.indexOf('/docs')).toBeLessThan(sources.indexOf('/docs/:path*'));
  });
});
