// The Node versions the docs promise must be the ones CI tests. RELEASING.md
// and the contract README still said "Node 20 + 22" after CI moved to four
// versions, so this reads the CI matrix and checks every docs statement of it.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const matrix = read('.github/workflows/ci.yml').match(/node-version:\s*\[([^\]]+)\]/);
const versions = matrix ? matrix[1].split(',').map((v) => v.trim()) : [];

describe('Node versions in the docs', () => {
  it('reads a CI matrix of more than one version', () => {
    expect(versions.length).toBeGreaterThan(1);
  });

  it('list every CI version where they name the supported set', () => {
    const statements = {
      'README.md': /Node\.js 20[^\n]*/,
      'CONTRIBUTING.md': /verified on Node\.js[^\n]*/,
      'docs-site/pages/ladder/0-create.md': /^Node 20[^\n]*/m,
      'docs-site/pages/ladder/6-deploy.md': /on Node 20[^\n]*/,
    };
    for (const [file, pattern] of Object.entries(statements)) {
      const line = read(file).match(pattern)?.[0] ?? '';
      expect(line, file).not.toBe('');
      for (const version of versions) expect(line, `${file}: Node ${version}`).toMatch(new RegExp(`\\b${version}\\b`));
    }
  });

  it('name a release check job for every CI version', () => {
    const releasing = read('RELEASING.md');
    for (const version of versions) expect(releasing).toContain(`CI / verify (${version})`);
  });

  it('do not describe the old two-version support anywhere', () => {
    for (const file of ['README.md', 'CONTRIBUTING.md', 'RELEASING.md', 'packages/contract/README.md']) {
      expect(read(file), file).not.toMatch(/Node(?:\.js)? 20 ?(?:\/|\+|and|or) ?22\b(?![,\d]| ?, ?24)/);
    }
  });
});
