import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parseMinorLine, snapshotDocs } from './docs-snapshot.mjs';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'vura-docs-snapshot-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'packages', 'core'), { recursive: true });
  mkdirSync(join(dir, 'docs-site', 'versions'), { recursive: true });
  cpSync(join(REPO_ROOT, 'packages', 'core', 'package.json'), join(dir, 'packages', 'core', 'package.json'));
  cpSync(join(REPO_ROOT, 'docs-site', 'versions.json'), join(dir, 'docs-site', 'versions.json'));
  cpSync(join(REPO_ROOT, 'docs-site', 'nav.mjs'), join(dir, 'docs-site', 'nav.mjs'));
  cpSync(join(REPO_ROOT, 'docs-site', 'pages'), join(dir, 'docs-site', 'pages'), { recursive: true });
  cpSync(join(REPO_ROOT, 'docs-site', 'versions', '0.9'), join(dir, 'docs-site', 'versions', '0.9'), { recursive: true });
  cpSync(join(REPO_ROOT, 'docs-site', 'vercel.json'), join(dir, 'docs-site', 'vercel.json'));
  cpSync(join(REPO_ROOT, 'vercel.json'), join(dir, 'vercel.json'));
  cpSync(join(REPO_ROOT, 'docs-site', 'llms.txt'), join(dir, 'docs-site', 'llms.txt'));
  return dir;
}

describe('docs-snapshot', () => {
  it('parses valid semver and rejects invalid versions', () => {
    expect(parseMinorLine('0.10.1')).toEqual({
      major: 0,
      minor: 10,
      patch: 1,
      minorLine: '0.10',
      exact: '0.10.1',
    });
    expect(() => parseMinorLine('not-a-version')).toThrow(/Invalid semver/);
  });

  it('updates latestExact, vercel redirects, and llms.txt in place on a patch bump', async () => {
    const dir = createFixture();
    const res = await snapshotDocs({ rootDir: dir, version: '0.10.1', date: '2026-12-15' });
    expect(res.mode).toBe('patch');
    expect(res.frozenMinor).toBeNull();
    expect(res.latest).toBe('0.10');
    expect(res.latestExact).toBe('0.10.1');
    expect(existsSync(join(dir, 'docs-site', 'versions', '0.10'))).toBe(false);

    const manifest = JSON.parse(readFileSync(join(dir, 'docs-site', 'versions.json'), 'utf8'));
    expect(manifest.latest).toBe('0.10');
    expect(manifest.latestExact).toBe('0.10.1');
    expect(manifest.versions[0]).toMatchObject({
      id: '0.10',
      exact: '0.10.1',
      tag: 'v0.10.1',
      status: 'latest',
      released: '2026-12-15',
    });

    const vercel = JSON.parse(readFileSync(join(dir, 'docs-site', 'vercel.json'), 'utf8'));
    expect(vercel.redirects.some((r) => r.source === '/v/0.10.1/:path*' && r.destination === '/:path*')).toBe(true);
    expect(vercel.redirects.some((r) => r.source === '/v/latest/:path*' && r.destination === '/:path*')).toBe(true);

    const llms = readFileSync(join(dir, 'docs-site', 'llms.txt'), 'utf8');
    expect(llms).toContain('Vura v0.10.1');
    expect(llms).toContain('https://vura.io/v/0.9/llms.txt');
  });

  it('freezes the outgoing minor line on a minor bump and archives it cleanly', async () => {
    const dir = createFixture();
    const res = await snapshotDocs({ rootDir: dir, version: '0.11.0', date: '2027-01-10' });
    expect(res.mode).toBe('minor');
    expect(res.frozenMinor).toBe('0.10');
    expect(res.latest).toBe('0.11');
    expect(res.latestExact).toBe('0.11.0');

    expect(existsSync(join(dir, 'docs-site', 'versions', '0.10', 'nav.mjs'))).toBe(true);
    expect(existsSync(join(dir, 'docs-site', 'versions', '0.10', 'pages', 'reference', 'cli.md'))).toBe(true);

    const manifest = JSON.parse(readFileSync(join(dir, 'docs-site', 'versions.json'), 'utf8'));
    expect(manifest.latest).toBe('0.11');
    expect(manifest.latestExact).toBe('0.11.0');
    expect(manifest.versions.map((v) => [v.id, v.status])).toEqual([
      ['0.11', 'latest'],
      ['0.10', 'archived'],
      ['0.9', 'archived'],
    ]);

    const vercel = JSON.parse(readFileSync(join(dir, 'docs-site', 'vercel.json'), 'utf8'));
    expect(vercel.redirects.some((r) => r.source === '/v/0.11.0/:path*' && r.destination === '/:path*')).toBe(true);
    expect(vercel.redirects.some((r) => r.source === '/v/0.10.0/:path*' && r.destination === '/v/0.10/:path*')).toBe(true);

    const llms = readFileSync(join(dir, 'docs-site', 'llms.txt'), 'utf8');
    expect(llms).toContain('Vura v0.11.0');
    expect(llms).toContain('https://vura.io/v/0.10/llms.txt');
    expect(llms).toContain('https://vura.io/v/0.9/llms.txt');
  });

  it('archives outgoing docs from git tag v<prev> when present instead of newer working-tree docs', async () => {
    const dir = createFixture();
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Bot',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Bot',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    const cliDoc = join(dir, 'docs-site', 'pages', 'reference', 'cli.md');
    writeFileSync(cliDoc, '# CLI v0.10.0\n\nv0.10.0-tagged-content\n');

    execFileSync('git', ['init'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'v0.10.0 release'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
    execFileSync('git', ['tag', 'v0.10.0'], { cwd: dir, env: gitEnv, stdio: 'ignore' });

    // Edit working tree for 0.11.0 before running docs:snapshot.
    writeFileSync(cliDoc, '# CLI v0.11.0\n\nv0.11.0-working-tree-content\n');

    const res = await snapshotDocs({ rootDir: dir, version: '0.11.0', date: '2027-01-10' });
    expect(res.mode).toBe('minor');
    expect(res.archivedFrom).toBe('v0.10.0');

    const archivedCli = readFileSync(join(dir, 'docs-site', 'versions', '0.10', 'pages', 'reference', 'cli.md'), 'utf8');
    expect(archivedCli).toContain('v0.10.0-tagged-content');
    expect(archivedCli).not.toContain('v0.11.0-working-tree-content');
    expect(readFileSync(cliDoc, 'utf8')).toContain('v0.11.0-working-tree-content');
  });

  it('makes no disk changes under --dry-run', async () => {
    const dir = createFixture();
    const before = readFileSync(join(dir, 'docs-site', 'versions.json'), 'utf8');
    writeFileSync(join(dir, 'docs-site', 'versions.json'), before);
    const res = await snapshotDocs({ rootDir: dir, version: '0.11.0', dryRun: true });
    expect(res.dryRun).toBe(true);
    expect(existsSync(join(dir, 'docs-site', 'versions', '0.10'))).toBe(false);
    expect(readFileSync(join(dir, 'docs-site', 'versions.json'), 'utf8')).toBe(before);
  });
});
