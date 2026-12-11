#!/usr/bin/env node
// Release-versioned docs snapshot automation (`pnpm run docs:snapshot`).
//
// Reads target version from `--version <x.y.z>` or `packages/core/package.json`:
//   - Patch bump (same major.minor as versions.json.latest):
//       updates `latestExact`, latest entry `exact`/`tag`/`released`, vercel.json
//       exact-version redirects, and regenerates docs-site/llms.txt in place.
//   - Minor or major bump (new major.minor):
//       freezes the outgoing minor line (`docs-site/pages/` and `docs-site/nav.mjs`)
//       into `docs-site/versions/<prev-minor>/`, marks the outgoing entry archived,
//       prepends the new latest minor entry to `docs-site/versions.json`, updates
//       vercel.json redirects, and regenerates `docs-site/llms.txt`.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generateLlmsTxt } from '../docs-site/llms-gen.mjs';

const SCRIPT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;

export function parseMinorLine(version) {
  const match = SEMVER_RE.exec(String(version ?? '').trim());
  if (!match) {
    throw new Error(`Invalid semver version: "${version}" (expected major.minor.patch)`);
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    minorLine: `${match[1]}.${match[2]}`,
    exact: match[0],
  };
}

const EXACT_SOURCE_RE = /^\/v\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\/|$)/;

/** Exact versions named by `/v/<x.y.z>` redirect sources. */
export function exactVersionsInRedirects(redirects) {
  const found = new Set();
  for (const r of redirects ?? []) {
    const match = typeof r?.source === 'string' ? EXACT_SOURCE_RE.exec(r.source) : null;
    if (match) found.add(match[1]);
  }
  return found;
}

/** The four redirects for one exact version: to the root while its minor line is latest, else to the archive. */
export function exactVersionRedirects(exact, entry) {
  const to = entry.status === 'latest' ? '/' : `/v/${entry.id}/`;
  const toPath = entry.status === 'latest' ? '/:path*' : `/v/${entry.id}/:path*`;
  return [
    { source: `/v/${exact}`, destination: to, permanent: false },
    { source: `/v/${exact}/`, destination: to, permanent: false },
    { source: `/v/${exact}/:path*`, destination: toPath, permanent: false },
    { source: `/v/${exact}/:path*/`, destination: toPath, permanent: false },
  ];
}

/**
 * Version redirects for `versionsData`, keeping every exact version that
 * `published` names: a patch release moves its minor line's `exact`, and the
 * previous patch's /v/<x.y.z> links must keep working. A published version
 * whose minor line is no longer in versions.json keeps its old redirects.
 */
export function buildVersionRedirects(versionsData, published = new Set(), previous = []) {
  const redirects = [
    { source: '/v/latest', destination: '/', permanent: false },
    { source: '/v/latest/', destination: '/', permanent: false },
    { source: '/v/latest/:path*', destination: '/:path*', permanent: false },
    { source: '/v/latest/:path*/', destination: '/:path*', permanent: false },
  ];
  const byMinor = new Map(versionsData.versions.map((entry) => [entry.id, entry]));
  const exacts = [...new Set([...versionsData.versions.map((entry) => entry.exact), ...published])];
  for (const exact of exacts) {
    const entry = byMinor.get(parseMinorLine(exact).minorLine);
    if (entry) {
      redirects.push(...exactVersionRedirects(exact, entry));
    } else {
      redirects.push(...previous.filter((r) => exactVersionsInRedirects([r]).has(exact)));
    }
  }
  return redirects;
}

function hasGitTagWithDocs(rootDir, tag) {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (resolve(top) !== resolve(rootDir)) return false;
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], {
      cwd: rootDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    execFileSync('git', ['cat-file', '-e', `${tag}:docs-site/nav.mjs`], {
      cwd: rootDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return true;
  } catch {
    return false;
  }
}

function exportDocsFromGitTag(rootDir, tag, targetSnapshotDir) {
  const navBuf = execFileSync('git', ['show', `${tag}:docs-site/nav.mjs`], {
    cwd: rootDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
  writeFileSync(join(targetSnapshotDir, 'nav.mjs'), navBuf);

  const treeOut = execFileSync('git', ['ls-tree', '-r', '-z', '--name-only', tag, 'docs-site/pages'], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
  for (const repoRel of treeOut.split('\0').filter(Boolean)) {
    if (!repoRel.startsWith('docs-site/pages/')) continue;
    const dest = join(targetSnapshotDir, repoRel.slice('docs-site/'.length));
    mkdirSync(dirname(dest), { recursive: true });
    const content = execFileSync('git', ['show', `${tag}:${repoRel}`], {
      cwd: rootDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    });
    writeFileSync(dest, content);
  }
}

function updateVercelRedirects(vercelPath, versionsData, dryRun) {
  if (!existsSync(vercelPath)) return false;
  const config = JSON.parse(readFileSync(vercelPath, 'utf8'));
  const existing = Array.isArray(config.redirects) ? config.redirects : [];
  const nonVersion = existing.filter((r) => typeof r?.source === 'string' && !r.source.startsWith('/v/'));
  const published = exactVersionsInRedirects(existing);
  config.redirects = [...nonVersion, ...buildVersionRedirects(versionsData, published, existing)];
  if (!dryRun) {
    writeFileSync(vercelPath, `${JSON.stringify(config, null, 2)}\n`);
  }
  return true;
}

/**
 * Snapshot or update versioned docs metadata for a target release version.
 *
 * @param {{
 *   rootDir?: string,
 *   version?: string,
 *   date?: string,
 *   dryRun?: boolean,
 *   force?: boolean,
 * }} [options]
 */
export async function snapshotDocs(options = {}) {
  const rootDir = resolve(options.rootDir ?? SCRIPT_ROOT);
  const docsSiteDir = join(rootDir, 'docs-site');
  const versionsPath = join(docsSiteDir, 'versions.json');
  const corePkgPath = join(rootDir, 'packages', 'core', 'package.json');

  const rawVersion = options.version ?? JSON.parse(readFileSync(corePkgPath, 'utf8')).version;
  const parsed = parseMinorLine(rawVersion);
  const releaseDate = options.date ?? new Date().toISOString().slice(0, 10);
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);

  const current = JSON.parse(readFileSync(versionsPath, 'utf8'));
  const prevMinor = current.latest;
  const prevLatestEntry = current.versions.find((v) => v.status === 'latest' && v.id === prevMinor);
  if (!prevLatestEntry) {
    throw new Error(`versions.json has no active latest entry for "${prevMinor}"`);
  }

  let mode;
  let frozenMinor = null;
  let archivedFrom = null;
  let next;

  if (parsed.minorLine === prevMinor) {
    mode = 'patch';
    const nextReleased = options.date
      ? releaseDate
      : parsed.exact === prevLatestEntry.exact
        ? prevLatestEntry.released
        : releaseDate;
    next = {
      latest: prevMinor,
      latestExact: parsed.exact,
      versions: current.versions.map((v) =>
        v.id === prevMinor
          ? { ...v, exact: parsed.exact, tag: `v${parsed.exact}`, status: 'latest', released: nextReleased }
          : v
      ),
    };
  } else {
    mode = 'minor';
    frozenMinor = prevMinor;
    const targetSnapshotDir = join(docsSiteDir, 'versions', prevMinor);
    if (existsSync(targetSnapshotDir) && !force) {
      throw new Error(`Snapshot directory already exists: ${targetSnapshotDir} (pass --force to replace)`);
    }
    const sourceTag = prevLatestEntry.tag || `v${prevLatestEntry.exact}`;
    const useTag = hasGitTagWithDocs(rootDir, sourceTag);
    archivedFrom = useTag ? sourceTag : 'working-tree';
    if (!useTag) {
      console.warn(`Warning: git tag ${sourceTag} not found (or missing docs-site/); archiving v${prevMinor} from working tree.`);
    }
    if (!dryRun) {
      if (existsSync(targetSnapshotDir)) rmSync(targetSnapshotDir, { recursive: true, force: true });
      mkdirSync(targetSnapshotDir, { recursive: true });
      if (useTag) {
        exportDocsFromGitTag(rootDir, sourceTag, targetSnapshotDir);
      } else {
        cpSync(join(docsSiteDir, 'pages'), join(targetSnapshotDir, 'pages'), { recursive: true });
        cpSync(join(docsSiteDir, 'nav.mjs'), join(targetSnapshotDir, 'nav.mjs'));
      }
    }

    const updatedOlder = current.versions
      .filter((v) => v.id !== parsed.minorLine)
      .map((v) => (v.id === prevMinor ? { ...v, status: 'archived' } : v));
    next = {
      latest: parsed.minorLine,
      latestExact: parsed.exact,
      versions: [
        {
          id: parsed.minorLine,
          exact: parsed.exact,
          tag: `v${parsed.exact}`,
          status: 'latest',
          released: releaseDate,
        },
        ...updatedOlder,
      ],
    };
  }

  const navMod = await import(`${pathToFileURL(join(docsSiteDir, 'nav.mjs')).href}?t=${Date.now()}`);
  const latestEntry = next.versions.find((v) => v.status === 'latest');
  const llmsTxt = generateLlmsTxt({
    version: latestEntry,
    versions: next.versions,
    docGroups: navMod.DOC_GROUPS,
    pagesDir: join(docsSiteDir, 'pages'),
  });

  if (!dryRun) {
    writeFileSync(versionsPath, `${JSON.stringify(next, null, 2)}\n`);
    writeFileSync(join(docsSiteDir, 'llms.txt'), llmsTxt);
  }
  updateVercelRedirects(join(docsSiteDir, 'vercel.json'), next, dryRun);
  updateVercelRedirects(join(rootDir, 'vercel.json'), next, dryRun);

  return {
    mode,
    frozenMinor,
    archivedFrom,
    latest: next.latest,
    latestExact: next.latestExact,
    dryRun,
    versions: next.versions,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--version' && argv[i + 1]) opts.version = argv[++i];
    else if (arg === '--date' && argv[i + 1]) opts.date = argv[++i];
    else if (arg === '--root' && argv[i + 1]) opts.rootDir = argv[++i];
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log('Usage: node scripts/docs-snapshot.mjs [--version <x.y.z>] [--date YYYY-MM-DD] [--dry-run] [--force]');
      process.exit(0);
    }
    const result = await snapshotDocs(opts);
    const action = result.mode === 'minor'
      ? `froze v${result.frozenMinor} and promoted v${result.latest} (v${result.latestExact})`
      : `updated v${result.latest} in place to v${result.latestExact}`;
    console.log(`OK: docs:snapshot ${result.dryRun ? '(dry-run) ' : ''}${action}`);
  } catch (err) {
    console.error(`docs:snapshot failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
