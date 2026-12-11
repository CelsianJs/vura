#!/usr/bin/env node
// Every published Vura version keeps its /v/<x.y.z> docs links.
//
// "Published" is every release tag v<x.y.z> whose minor line has an entry in
// docs-site/versions.json, plus each entry's own `exact`. Each one needs its
// four redirects, with the right destination, in vercel.json and
// docs-site/vercel.json. A docs:snapshot run once dropped the previous patch
// release's redirects (0.12.0 when 0.12.1 shipped) and nothing noticed.
//
// Needs the release tags: in CI, check out with `fetch-tags: true`.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exactVersionRedirects, parseMinorLine } from './docs-snapshot.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TAG_RE = /^v(\d+\.\d+\.\d+)$/;

/** Exact versions from release tags (`v<x.y.z>`, no prereleases). */
export function releaseTags(rootDir = ROOT) {
  const out = execFileSync('git', ['tag', '--list', 'v*'], { cwd: rootDir, encoding: 'utf8' });
  return out.split('\n').map((tag) => TAG_RE.exec(tag.trim())?.[1]).filter(Boolean);
}

/**
 * Problems with the version redirects in `configs` (name -> parsed vercel.json),
 * for the versions in `versionsData` and the released `tags`. Empty when every
 * published version has all four redirects with the right destinations.
 */
export function versionRedirectProblems(versionsData, tags, configs) {
  const byMinor = new Map(versionsData.versions.map((entry) => [entry.id, entry]));
  const published = new Set(versionsData.versions.map((entry) => entry.exact));
  for (const exact of tags) {
    if (byMinor.has(parseMinorLine(exact).minorLine)) published.add(exact);
  }
  const problems = [];
  for (const [name, config] of Object.entries(configs)) {
    const have = new Map((config.redirects ?? []).map((r) => [r.source, r.destination]));
    for (const exact of [...published].sort()) {
      const entry = byMinor.get(parseMinorLine(exact).minorLine);
      for (const want of exactVersionRedirects(exact, entry)) {
        if (!have.has(want.source)) problems.push(`${name}: ${want.source} is missing (published ${exact})`);
        else if (have.get(want.source) !== want.destination) {
          problems.push(`${name}: ${want.source} goes to ${have.get(want.source)}, expected ${want.destination}`);
        }
      }
    }
  }
  return problems;
}

export function checkVersionRedirects(rootDir = ROOT) {
  const tags = releaseTags(rootDir);
  if (tags.length === 0) {
    throw new Error('no v<x.y.z> release tags found: fetch tags first (actions/checkout with fetch-tags: true)');
  }
  const read = (path) => JSON.parse(readFileSync(join(rootDir, path), 'utf8'));
  return versionRedirectProblems(read('docs-site/versions.json'), tags, {
    'vercel.json': read('vercel.json'),
    'docs-site/vercel.json': read('docs-site/vercel.json'),
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const problems = checkVersionRedirects();
    if (problems.length > 0) {
      console.error(`Version redirects: ${problems.length} problem(s). Run pnpm docs:snapshot, or restore them:`);
      for (const problem of problems) console.error(`  - ${problem}`);
      process.exit(1);
    }
    console.log('OK: every published version keeps its /v/<x.y.z> redirects');
  } catch (err) {
    console.error(`check-version-redirects failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
