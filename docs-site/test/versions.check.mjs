// Release-versioned docs verification (`pnpm run check:docs-versions`).
// Verifies versions.json <-> packages/core/package.json alignment, both Vercel
// and --vura platform builds, canonical/noindex/banner metadata, accessible
// version switcher, per-version search isolation, zero broken internal links
// across latest (0.10) + alias (/v/0.10) + archived (/v/0.9), llms.txt/llms-full.txt,
// and Vercel redirects.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';

const DOCS_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPO_ROOT = dirname(DOCS_ROOT);
const BUILD_SCRIPT = join(DOCS_ROOT, 'build.mjs');

const versions = JSON.parse(readFileSync(join(DOCS_ROOT, 'versions.json'), 'utf8'));
const corePkg = JSON.parse(readFileSync(join(REPO_ROOT, 'packages', 'core', 'package.json'), 'utf8'));
const docsVercel = JSON.parse(readFileSync(join(DOCS_ROOT, 'vercel.json'), 'utf8'));
const rootVercel = JSON.parse(readFileSync(join(REPO_ROOT, 'vercel.json'), 'utf8'));

function runBuild(args) {
  execFileSync(process.execPath, [BUILD_SCRIPT, ...args], {
    cwd: DOCS_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function walkHtml(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkHtml(full, out);
    else if (entry.isFile() && entry.name === 'index.html') out.push(full);
  }
  return out;
}

function loadSearchBox(src) {
  const sandbox = { setTimeout, clearTimeout, AbortController, Promise };
  vm.runInNewContext(src, sandbox);
  return sandbox.__vuraDocsSearch;
}

const workDir = mkdtempSync(join(tmpdir(), 'vura-docs-versions-check-'));
const vercelOut = join(workDir, 'vercel-dist');
const vuraOut = join(workDir, 'vura-dist');

test.before(() => {
  runBuild(['--out', vercelOut]);
  runBuild(['--vura', '--out', vuraOut]);
});

test.after(() => {
  rmSync(workDir, { recursive: true, force: true });
});

test('versions.json matches packages/core/package.json and archived snapshots exist', () => {
  assert.equal(versions.latestExact, corePkg.version, 'versions.json latestExact must match packages/core/package.json');
  const [maj, min] = corePkg.version.split('.');
  assert.equal(versions.latest, `${maj}.${min}`, 'versions.json latest must match major.minor');

  const latestEntries = versions.versions.filter((v) => v.status === 'latest');
  assert.equal(latestEntries.length, 1, 'versions.json must have exactly one latest entry');
  assert.equal(latestEntries[0].id, versions.latest);
  assert.equal(latestEntries[0].exact, versions.latestExact);
  assert.equal(latestEntries[0].tag, `v${versions.latestExact}`);

  const archived = versions.versions.filter((v) => v.status === 'archived');
  assert.ok(archived.length >= 1, 'versions.json must track archived minor lines (e.g. 0.9)');
  for (const v of archived) {
    assert.ok(existsSync(join(DOCS_ROOT, 'versions', v.id, 'pages')), `missing frozen pages for v${v.id}`);
    assert.ok(existsSync(join(DOCS_ROOT, 'versions', v.id, 'nav.mjs')), `missing frozen nav.mjs for v${v.id}`);
  }
});

test('canonical unprefixed latest and /v/0.10 alias carry canonical -> latest and no outdated banner', () => {
  const latestId = versions.latest;
  const latestRoot = readFileSync(join(vercelOut, 'index.html'), 'utf8');
  assert.match(latestRoot, /<link rel="canonical" href="https:\/\/vura\.io\/">/);
  assert.doesNotMatch(latestRoot, /<meta name="robots" content="noindex/);
  assert.doesNotMatch(latestRoot, /class="version-banner"/);
  assert.ok(latestRoot.includes(`v${versions.latestExact}`), 'landing page must mention exact latest version');

  const latestDoc = readFileSync(join(vercelOut, 'reference/cli/index.html'), 'utf8');
  assert.match(latestDoc, /<link rel="canonical" href="https:\/\/vura\.io\/reference\/cli\/">/);
  assert.doesNotMatch(latestDoc, /<meta name="robots" content="noindex/);
  assert.doesNotMatch(latestDoc, /class="version-banner"/);

  const aliasRoot = readFileSync(join(vercelOut, 'v', latestId, 'index.html'), 'utf8');
  assert.match(aliasRoot, /<link rel="canonical" href="https:\/\/vura\.io\/">/);
  assert.doesNotMatch(aliasRoot, /<meta name="robots" content="noindex/);
  assert.doesNotMatch(aliasRoot, /class="version-banner"/);

  const aliasDoc = readFileSync(join(vercelOut, 'v', latestId, 'reference/cli/index.html'), 'utf8');
  assert.match(aliasDoc, /<link rel="canonical" href="https:\/\/vura\.io\/reference\/cli\/">/);
  assert.doesNotMatch(aliasDoc, /<meta name="robots" content="noindex/);
  assert.doesNotMatch(aliasDoc, /class="version-banner"/);
});

test('archived /v/0.9 pages emit noindex, follow and sticky outdated-version banner linking to latest', () => {
  for (const archived of versions.versions.filter((v) => v.status === 'archived')) {
    const archivedDir = join(vercelOut, 'v', archived.id);
    const files = walkHtml(archivedDir);
    assert.ok(files.length >= 30, `expected >= 30 HTML pages under /v/${archived.id}`);
    for (const file of files) {
      const html = readFileSync(file, 'utf8');
      assert.match(html, /<meta name="robots" content="noindex, follow">/, `${file}: missing noindex, follow`);
      assert.doesNotMatch(html, /<link rel="canonical"/, `${file}: archived page must not emit canonical`);
      assert.match(
        html,
        new RegExp(`You are viewing docs for v${archived.id.replace('.', '\\.')}\\. <a href="(/[^"]*)">View the latest release \\(v${versions.latestExact.replace(/\./g, '\\.')}\\)</a>`),
        `${file}: missing outdated-version banner`
      );
      const bannerMatch = html.match(/class="version-banner"[\s\S]*?<a href="([^"]+)">/);
      assert.ok(bannerMatch, `${file}: missing banner link`);
      const target = bannerMatch[1];
      const targetHtml = target === '/'
        ? join(vercelOut, 'index.html')
        : join(vercelOut, target.replace(/^\//, ''), 'index.html');
      assert.ok(existsSync(targetHtml), `${file}: banner target ${target} does not exist in latest build`);
    }
  }
});

test('accessible version switcher renders in nav and preserves route slugs across versions', () => {
  const latestCli = readFileSync(join(vercelOut, 'reference/cli/index.html'), 'utf8');
  assert.match(latestCli, new RegExp(`<details class="version-switcher" data-current-version="${versions.latest.replace('.', '\\.')}"`));
  assert.ok(latestCli.includes(`v${versions.latest} (Latest)`), `expected v${versions.latest} (Latest) in switcher`);
  assert.match(latestCli, /href="\/v\/0\.9\/reference\/cli"/);
  assert.doesNotMatch(latestCli, /<span class="logo-badge">/);

  const archivedCli = readFileSync(join(vercelOut, 'v/0.9/reference/cli/index.html'), 'utf8');
  assert.match(archivedCli, /<details class="version-switcher" data-current-version="0\.9"/);
  assert.match(archivedCli, /href="\/reference\/cli"/);
  assert.match(archivedCli, /href="\/v\/0\.9\/reference\/cli"[^>]*aria-current="true"/);
});

test('search scripts and indexes are strictly scoped per version', async () => {
  const latestJs = readFileSync(join(vercelOut, 'search.js'), 'utf8');
  const latestCore = loadSearchBox(latestJs);
  assert.equal(latestCore.config.indexUrl, '/search-index.json');
  assert.ok(latestCore.config.titles.length > 100);
  assert.ok(latestCore.config.titles.every((t) => !t.p.startsWith('/v/')), 'latest search must never contain /v/ routes');

  const latestIdx = JSON.parse(readFileSync(join(vercelOut, 'search-index.json'), 'utf8'));
  assert.equal(latestIdx.version, versions.latest);
  assert.ok(latestIdx.records.length > 100);
  assert.ok(latestIdx.records.every((r) => !r.page.startsWith('/v/')), 'latest search-index.json must exclude archived versions');

  const archivedJs = readFileSync(join(vercelOut, 'v/0.9/search.js'), 'utf8');
  const archivedCore = loadSearchBox(archivedJs);
  assert.equal(archivedCore.config.key, '', 'archived search must never embed latest Headband key');
  assert.equal(archivedCore.config.indexUrl, '/v/0.9/search-index.json');
  assert.ok(archivedCore.config.titles.length > 100);
  assert.ok(archivedCore.config.titles.every((t) => t.p.startsWith('/v/0.9/')), 'v0.9 search titles must all be under /v/0.9/');

  const archivedIdx = JSON.parse(readFileSync(join(vercelOut, 'v/0.9/search-index.json'), 'utf8'));
  assert.equal(archivedIdx.version, '0.9');
  assert.ok(archivedIdx.records.length > 100);
  assert.ok(archivedIdx.records.every((r) => r.page.startsWith('/v/0.9/')), 'v0.9 search-index.json must only contain /v/0.9/ pages');

  // Verify local-index search on v0.9 returns only /v/0.9/ URLs.
  const core = archivedCore.createCore(archivedCore.config, {
    fetch: async (url) => {
      assert.equal(url, '/v/0.9/search-index.json');
      return new Response(JSON.stringify(archivedIdx), { status: 200 });
    },
  });
  const res = await core.search('cookieSession');
  assert.equal(res.source, 'local-index');
  assert.ok(res.results.length > 0);
  assert.ok(res.results.every((r) => r.href.startsWith('/v/0.9/')), 'v0.9 search results must only link to /v/0.9/');

  // Verify archived HTML loads /v/0.9/search.js (not /search.js).
  const archivedHtml = readFileSync(join(vercelOut, 'v/0.9/reference/cli/index.html'), 'utf8');
  assert.match(archivedHtml, /<script src="\/v\/0\.9\/search\.js" defer><\/script>/);
  assert.doesNotMatch(archivedHtml, /<script src="\/search\.js" defer><\/script>/);
});

test('zero broken internal links or fragments across latest, /v/0.10, and /v/0.9', () => {
  const htmlFiles = walkHtml(vercelOut);
  assert.ok(htmlFiles.length >= 100, `expected >= 100 total built HTML files, got ${htmlFiles.length}`);

  const redirectSources = new Set(docsVercel.redirects.map((r) => r.source.replace(/\/+$/, '') || '/'));
  const headingCache = new Map();
  function headingsOf(htmlPath) {
    if (!headingCache.has(htmlPath)) {
      const content = readFileSync(htmlPath, 'utf8');
      const ids = new Set([...content.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
      headingCache.set(htmlPath, ids);
    }
    return headingCache.get(htmlPath);
  }

  const broken = [];
  for (const file of htmlFiles) {
    const html = readFileSync(file, 'utf8');
    for (const match of html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)) {
      const href = match[1];
      if (href.startsWith('http://') || href.startsWith('https://') || href.startsWith('mailto:')) continue;
      if (href.startsWith('#')) {
        const frag = decodeURIComponent(href.slice(1));
        if (!headingsOf(file).has(frag)) broken.push(`${file} -> ${href} (missing local id)`);
        continue;
      }
      if (!href.startsWith('/')) continue;
      const hashIdx = href.indexOf('#');
      const pathPart = hashIdx === -1 ? href : href.slice(0, hashIdx);
      const frag = hashIdx === -1 ? '' : decodeURIComponent(href.slice(hashIdx + 1));
      const cleanPath = pathPart === '/' ? '/' : pathPart.replace(/\/+$/, '');

      if (redirectSources.has(cleanPath)) continue;

      const htmlTarget = cleanPath === '/'
        ? join(vercelOut, 'index.html')
        : join(vercelOut, cleanPath.replace(/^\//, ''), 'index.html');
      const fileTarget = join(vercelOut, cleanPath.replace(/^\//, ''));

      if (existsSync(htmlTarget)) {
        if (frag && !headingsOf(htmlTarget).has(frag)) {
          broken.push(`${file} -> ${href} (missing fragment #${frag})`);
        }
      } else if (!existsSync(fileTarget)) {
        broken.push(`${file} -> ${href} (target not found)`);
      }
    }
  }
  assert.deepEqual(broken, [], `broken internal links:\n${broken.join('\n')}`);
});

test('llms.txt, llms-full.txt, and /v/<id>/llms.txt are emitted and valid', () => {
  const rootLlms = readFileSync(join(vercelOut, 'llms.txt'), 'utf8');
  assert.ok(rootLlms.includes(`v${versions.latestExact}`));
  assert.ok(rootLlms.includes('https://vura.io/llms-full.txt'));
  assert.ok(rootLlms.includes('https://vura.io/v/0.9/llms.txt'));

  const fullLlms = readFileSync(join(vercelOut, 'llms-full.txt'), 'utf8');
  assert.ok(fullLlms.includes(`Vura v${versions.latestExact}`));
  assert.ok(fullLlms.includes('# CLI reference'));

  const archivedLlms = readFileSync(join(vercelOut, 'v/0.9/llms.txt'), 'utf8');
  assert.ok(archivedLlms.includes('v0.9.0'));
  assert.ok(archivedLlms.includes('https://vura.io/v/0.9/reference/cli.md'));
});

test('--vura build produces valid dist/static/** and manifest.json covering all versions and feeds', () => {
  const manifestPath = join(vuraOut, 'manifest.json');
  const staticRoot = join(vuraOut, 'static');
  assert.ok(existsSync(manifestPath), 'missing manifest.json in --vura build');
  assert.ok(existsSync(staticRoot), 'missing static/ directory in --vura build');

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.ok(Array.isArray(manifest.pages) && manifest.pages.length >= 200);

  const byUrl = new Map(manifest.pages.map((p) => [p.urlPattern, p]));
  const required = [
    '/',
    '/reference/cli',
    '/llms.txt',
    '/llms-full.txt',
    '/search.js',
    '/search-index.json',
    `/v/${versions.latest}`,
    `/v/${versions.latest}/reference/cli`,
    `/v/${versions.latest}/llms.txt`,
    `/v/${versions.latest}/search.js`,
    `/v/${versions.latest}/search-index.json`,
    '/v/0.9',
    '/v/0.9/reference/cli',
    '/v/0.9/llms.txt',
    '/v/0.9/llms-full.txt',
    '/v/0.9/search.js',
    '/v/0.9/search-index.json',
  ];
  for (const url of required) {
    assert.ok(byUrl.has(url), `manifest.json missing route ${url}`);
  }

  for (const page of manifest.pages) {
    assert.equal(page.mode, 'static');
    const diskPath = page.config?.staticKey
      ? join(staticRoot, page.config.staticKey)
      : page.urlPattern === '/'
        ? join(staticRoot, 'index.html')
        : join(staticRoot, page.urlPattern.replace(/^\//, ''), 'index.html');
    assert.ok(existsSync(diskPath), `manifest route ${page.urlPattern} missing file on disk: ${diskPath}`);
  }
});

test('docs-site/vercel.json and root vercel.json define /v/latest and exact-version redirects', () => {
  for (const [label, cfg] of [['docs-site/vercel.json', docsVercel], ['vercel.json', rootVercel]]) {
    const has = (source, destination) =>
      cfg.redirects.some((r) => r.source === source && r.destination === destination);
    assert.ok(has('/v/latest/:path*', '/:path*'), `${label}: missing /v/latest/:path* -> /:path*`);
    assert.ok(has(`/v/${versions.latestExact}/:path*`, '/:path*'), `${label}: missing /v/${versions.latestExact}/:path* -> /:path*`);
    assert.ok(has('/v/0.9.0/:path*', '/v/0.9/:path*'), `${label}: missing /v/0.9.0/:path* -> /v/0.9/:path*`);
  }
});
