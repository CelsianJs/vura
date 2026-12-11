import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { exactVersionsInRedirects, parseMinorLine, snapshotDocs } from './docs-snapshot.mjs';
import { versionRedirectProblems } from './check-version-redirects.mjs';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const tempDirs = [];

const repoManifest = JSON.parse(readFileSync(join(REPO_ROOT, 'docs-site', 'versions.json'), 'utf8'));
const currentExact = JSON.parse(readFileSync(join(REPO_ROOT, 'packages', 'core', 'package.json'), 'utf8')).version;
const currentParsed = parseMinorLine(currentExact);
const currentMinor = currentParsed.minorLine;
const nextPatchExact = `${currentParsed.major}.${currentParsed.minor}.${currentParsed.patch + 1}`;
const nextMinor = `${currentParsed.major}.${currentParsed.minor + 1}`;
const nextMinorExact = `${currentParsed.major}.${currentParsed.minor + 1}.0`;
const archivedIds = repoManifest.versions.filter((v) => v.status === 'archived').map((v) => v.id);

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'vura-docs-snapshot-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'packages', 'core'), { recursive: true });
  cpSync(join(REPO_ROOT, 'packages', 'core', 'package.json'), join(dir, 'packages', 'core', 'package.json'));
  cpSync(join(REPO_ROOT, 'docs-site', 'versions.json'), join(dir, 'docs-site', 'versions.json'));
  cpSync(join(REPO_ROOT, 'docs-site', 'nav.mjs'), join(dir, 'docs-site', 'nav.mjs'));
  cpSync(join(REPO_ROOT, 'docs-site', 'pages'), join(dir, 'docs-site', 'pages'), { recursive: true });
  cpSync(join(REPO_ROOT, 'docs-site', 'versions'), join(dir, 'docs-site', 'versions'), { recursive: true });
  cpSync(join(REPO_ROOT, 'docs-site', 'vercel.json'), join(dir, 'docs-site', 'vercel.json'));
  cpSync(join(REPO_ROOT, 'vercel.json'), join(dir, 'vercel.json'));
  cpSync(join(REPO_ROOT, 'docs-site', 'llms.txt'), join(dir, 'docs-site', 'llms.txt'));
  return dir;
}

describe('docs-snapshot', () => {
  it('parses valid semver and rejects invalid versions', () => {
    expect(parseMinorLine(nextPatchExact)).toEqual({
      major: currentParsed.major,
      minor: currentParsed.minor,
      patch: currentParsed.patch + 1,
      minorLine: currentMinor,
      exact: nextPatchExact,
    });
    expect(() => parseMinorLine('not-a-version')).toThrow(/Invalid semver/);
  });

  it('updates latestExact, vercel redirects, and llms.txt in place on a patch bump', async () => {
    const dir = createFixture();
    const res = await snapshotDocs({ rootDir: dir, version: nextPatchExact, date: '2026-12-15' });
    expect(res.mode).toBe('patch');
    expect(res.frozenMinor).toBeNull();
    expect(res.latest).toBe(currentMinor);
    expect(res.latestExact).toBe(nextPatchExact);
    expect(existsSync(join(dir, 'docs-site', 'versions', currentMinor))).toBe(false);

    const manifest = JSON.parse(readFileSync(join(dir, 'docs-site', 'versions.json'), 'utf8'));
    expect(manifest.latest).toBe(currentMinor);
    expect(manifest.latestExact).toBe(nextPatchExact);
    expect(manifest.versions[0]).toMatchObject({
      id: currentMinor,
      exact: nextPatchExact,
      tag: `v${nextPatchExact}`,
      status: 'latest',
      released: '2026-12-15',
    });

    const vercel = JSON.parse(readFileSync(join(dir, 'docs-site', 'vercel.json'), 'utf8'));
    expect(vercel.redirects.some((r) => r.source === `/v/${nextPatchExact}/:path*` && r.destination === '/:path*')).toBe(true);
    expect(vercel.redirects.some((r) => r.source === '/v/latest/:path*' && r.destination === '/:path*')).toBe(true);

    const llms = readFileSync(join(dir, 'docs-site', 'llms.txt'), 'utf8');
    expect(llms).toContain(`Vura v${nextPatchExact}`);
    for (const id of archivedIds) {
      expect(llms).toContain(`https://vura.io/v/${id}/llms.txt`);
    }
  });

  it('keeps every published version’s redirects across a patch and then a minor bump', async () => {
    // Regression: the snapshot rebuilt /v/<x.y.z> redirects from each minor
    // line's current exact only, so a patch release dropped the previous
    // patch's links (0.12.0 when 0.12.1 shipped).
    const dir = createFixture();
    const files = ['vercel.json', join('docs-site', 'vercel.json')];
    const exacts = (file) => exactVersionsInRedirects(JSON.parse(readFileSync(join(dir, file), 'utf8')).redirects);
    const before = files.map(exacts);

    await snapshotDocs({ rootDir: dir, version: nextPatchExact, date: '2026-12-15' });
    for (const [i, file] of files.entries()) {
      const after = exacts(file);
      for (const exact of before[i]) expect(after, `${file} lost /v/${exact}`).toContain(exact);
      expect(after).toContain(nextPatchExact);
    }

    await snapshotDocs({ rootDir: dir, version: nextMinorExact, date: '2027-01-10' });
    const manifest = JSON.parse(readFileSync(join(dir, 'docs-site', 'versions.json'), 'utf8'));
    for (const file of files) {
      const vercel = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      // The whole outgoing minor line now points at its archive, not the root.
      for (const exact of [currentExact, nextPatchExact]) {
        expect(vercel.redirects).toContainEqual({ source: `/v/${exact}/:path*`, destination: `/v/${currentMinor}/:path*`, permanent: false });
      }
      expect(versionRedirectProblems(manifest, [...before[0], nextPatchExact, nextMinorExact], { [file]: vercel })).toEqual([]);
    }
  });

  it('flags a published version whose redirects disappeared or point at the wrong docs', () => {
    const versions = { versions: [
      { id: '0.12', exact: '0.12.1', status: 'latest' },
      { id: '0.11', exact: '0.11.0', status: 'archived' },
    ] };
    const full = (exact, to, toPath) => [
      { source: `/v/${exact}`, destination: to }, { source: `/v/${exact}/`, destination: to },
      { source: `/v/${exact}/:path*`, destination: toPath }, { source: `/v/${exact}/:path*/`, destination: toPath },
    ];
    const ok = { redirects: [...full('0.12.1', '/', '/:path*'), ...full('0.12.0', '/', '/:path*'), ...full('0.11.0', '/v/0.11/', '/v/0.11/:path*')] };
    // 0.8.3 is a tag from before versioned docs: its minor line has no entry, so it needs no redirect.
    const tags = ['0.8.3', '0.11.0', '0.12.0', '0.12.1'];
    expect(versionRedirectProblems(versions, tags, { 'vercel.json': ok })).toEqual([]);

    const dropped = { redirects: ok.redirects.filter((r) => !r.source.startsWith('/v/0.12.0')) };
    expect(versionRedirectProblems(versions, tags, { 'vercel.json': dropped })).toEqual([
      'vercel.json: /v/0.12.0 is missing (published 0.12.0)',
      'vercel.json: /v/0.12.0/ is missing (published 0.12.0)',
      'vercel.json: /v/0.12.0/:path* is missing (published 0.12.0)',
      'vercel.json: /v/0.12.0/:path*/ is missing (published 0.12.0)',
    ]);

    const wrong = { redirects: ok.redirects.map((r) => (r.source === '/v/0.11.0/:path*' ? { ...r, destination: '/:path*' } : r)) };
    expect(versionRedirectProblems(versions, tags, { 'vercel.json': wrong })).toEqual([
      'vercel.json: /v/0.11.0/:path* goes to /:path*, expected /v/0.11/:path*',
    ]);
  });

  it('freezes the outgoing minor line on a minor bump and archives it cleanly', async () => {
    const dir = createFixture();
    const res = await snapshotDocs({ rootDir: dir, version: nextMinorExact, date: '2027-01-10' });
    expect(res.mode).toBe('minor');
    expect(res.frozenMinor).toBe(currentMinor);
    expect(res.latest).toBe(nextMinor);
    expect(res.latestExact).toBe(nextMinorExact);

    expect(existsSync(join(dir, 'docs-site', 'versions', currentMinor, 'nav.mjs'))).toBe(true);
    expect(existsSync(join(dir, 'docs-site', 'versions', currentMinor, 'pages', 'reference', 'cli.md'))).toBe(true);

    const manifest = JSON.parse(readFileSync(join(dir, 'docs-site', 'versions.json'), 'utf8'));
    expect(manifest.latest).toBe(nextMinor);
    expect(manifest.latestExact).toBe(nextMinorExact);
    expect(manifest.versions.map((v) => [v.id, v.status])).toEqual([
      [nextMinor, 'latest'],
      [currentMinor, 'archived'],
      ...archivedIds.map((id) => [id, 'archived']),
    ]);

    const vercel = JSON.parse(readFileSync(join(dir, 'docs-site', 'vercel.json'), 'utf8'));
    expect(vercel.redirects.some((r) => r.source === `/v/${nextMinorExact}/:path*` && r.destination === '/:path*')).toBe(true);
    expect(vercel.redirects.some((r) => r.source === `/v/${currentExact}/:path*` && r.destination === `/v/${currentMinor}/:path*`)).toBe(true);

    const llms = readFileSync(join(dir, 'docs-site', 'llms.txt'), 'utf8');
    expect(llms).toContain(`Vura v${nextMinorExact}`);
    expect(llms).toContain(`https://vura.io/v/${currentMinor}/llms.txt`);
    for (const id of archivedIds) {
      expect(llms).toContain(`https://vura.io/v/${id}/llms.txt`);
    }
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
    writeFileSync(cliDoc, `# CLI v${currentExact}\n\nv${currentExact}-tagged-content\n`);

    execFileSync('git', ['init'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', `v${currentExact} release`], { cwd: dir, env: gitEnv, stdio: 'ignore' });
    execFileSync('git', ['tag', `v${currentExact}`], { cwd: dir, env: gitEnv, stdio: 'ignore' });

    // Edit working tree for the next minor before running docs:snapshot.
    writeFileSync(cliDoc, `# CLI v${nextMinorExact}\n\nv${nextMinorExact}-working-tree-content\n`);

    const res = await snapshotDocs({ rootDir: dir, version: nextMinorExact, date: '2027-01-10' });
    expect(res.mode).toBe('minor');
    expect(res.archivedFrom).toBe(`v${currentExact}`);

    const archivedCli = readFileSync(join(dir, 'docs-site', 'versions', currentMinor, 'pages', 'reference', 'cli.md'), 'utf8');
    expect(archivedCli).toContain(`v${currentExact}-tagged-content`);
    expect(archivedCli).not.toContain(`v${nextMinorExact}-working-tree-content`);
    expect(readFileSync(cliDoc, 'utf8')).toContain(`v${nextMinorExact}-working-tree-content`);
  });

  it('makes no disk changes under --dry-run', async () => {
    const dir = createFixture();
    const before = readFileSync(join(dir, 'docs-site', 'versions.json'), 'utf8');
    writeFileSync(join(dir, 'docs-site', 'versions.json'), before);
    const res = await snapshotDocs({ rootDir: dir, version: nextMinorExact, dryRun: true });
    expect(res.dryRun).toBe(true);
    expect(existsSync(join(dir, 'docs-site', 'versions', currentMinor))).toBe(false);
    expect(readFileSync(join(dir, 'docs-site', 'versions.json'), 'utf8')).toBe(before);
  });
});
