// vura.io static build: rendered through What Framework (what-server's
// renderToString). Chrome (head/nav/version switcher/banner/sidebar/footer) is
// authored as What; page content comes from Markdown in pages/**/*.md -> marked.parse.
// Landing page (pages/index.html) is raw HTML wrapped in nav+footer chrome.
//
// Release-versioned output (driven by docs-site/versions.json):
//   latest (e.g. 0.10)  -> canonical unprefixed routes (/, /ladder/..., /reference/...)
//                          plus /v/0.10/... alias with canonical -> unprefixed latest
//   archived (e.g. 0.9) -> /v/0.9/... with noindex, follow and sticky outdated banner
//   per-version search  -> /search.js + /search-index.json and /v/<id>/search.{js,-index.json}
//   agent feeds         -> /llms.txt, /llms-full.txt, and /v/<id>/llms{.txt,-full.txt}
//
// Two output shapes:
//   default        -> dist/<clean-route>/index.html  (flat; served by Vercel for vura.io)
//   --vura flag    -> dist/static/<clean-route>/index.html + dist/manifest.json
//                    (the Vura Platform artifact shape ingested by `vura deploy`)
//   --out <dir>    -> optional custom output directory (defaults to docs-site/dist)
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  rmSync,
  copyFileSync,
  readdirSync,
} from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { renderToString } from 'what-framework/server';
import { h } from 'what-framework';
import { marked } from 'marked';
import { DOC_GROUPS as LATEST_DOC_GROUPS } from './nav.mjs';
import { runDocsSearch } from './search/build-step.mjs';
import { generateLlmsFullTxt, generateLlmsTxt, SITE_ORIGIN } from './llms-gen.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ENTRY_ROUTE = '/ladder/0-create';

function parseOutDir(argv) {
  const idx = argv.indexOf('--out');
  if (idx !== -1 && argv[idx + 1]) return resolve(argv[idx + 1]);
  return join(ROOT, 'dist');
}

const DIST = parseOutDir(process.argv);
const VURA = process.argv.includes('--vura') || process.env.VURA_BUILD === '1';
const STATIC_DIR = VURA ? join(DIST, 'static') : DIST;

// Collected route entries for the Vura manifest. Each write/asset helper pushes
// a unique entry keyed by urlPattern.
const manifestPages = [];
const seenManifestUrls = new Set();

function recordManifest(entry) {
  if (seenManifestUrls.has(entry.urlPattern)) return;
  seenManifestUrls.add(entry.urlPattern);
  manifestPages.push(entry);
}

// ---------------------------------------------------------------------------
// Versions manifest & monorepo version check
// ---------------------------------------------------------------------------
function readPackageVersion() {
  const candidates = [
    join(ROOT, '..', 'packages', 'core', 'package.json'),
    join(ROOT, 'node_modules', '@celsian', 'vura-core', 'package.json'),
  ];
  for (const p of candidates) {
    try {
      const { version } = JSON.parse(readFileSync(p, 'utf8'));
      if (version) return version;
    } catch { /* try next */ }
  }
  return null;
}

function readVersionsConfig() {
  const configPath = join(ROOT, 'versions.json');
  const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  if (!parsed || typeof parsed.latest !== 'string' || !Array.isArray(parsed.versions) || parsed.versions.length === 0) {
    throw new Error('docs-site build: invalid versions.json');
  }
  const latestEntry = parsed.versions.find((v) => v.id === parsed.latest && v.status === 'latest');
  if (!latestEntry) {
    throw new Error(`docs-site build: versions.json has no latest entry matching "${parsed.latest}"`);
  }
  const pkgVersion = readPackageVersion();
  if (pkgVersion && pkgVersion !== parsed.latestExact) {
    console.warn(`  ! versions.json latestExact (${parsed.latestExact}) differs from packages/core/package.json (${pkgVersion})`);
  }
  return {
    latest: parsed.latest,
    latestExact: parsed.latestExact || pkgVersion || latestEntry.exact,
    latestEntry,
    versions: parsed.versions,
  };
}

// ---------------------------------------------------------------------------
// Heading slugger (GitHub-style ids, unique per page)
// ---------------------------------------------------------------------------
let headingIds = new Map();
function headingSlug(html) {
  let text = html.replace(/<[^>]*>/g, '');
  text = text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|#39);/gi, (m, e) => {
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" }[e.toLowerCase()];
    if (named) return named;
    const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    try {
      return String.fromCodePoint(n);
    } catch {
      return '';
    }
  });
  const base = text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-') || 'section';
  let id = base;
  for (let n = headingIds.get(base) ?? 0; headingIds.has(id); n++) id = `${base}-${n + 1}`;
  headingIds.set(base, (headingIds.get(base) ?? 0) + 1);
  if (id !== base) headingIds.set(id, 1);
  return id;
}

marked.use({
  renderer: {
    heading({ tokens, depth }) {
      const inner = this.parser.parseInline(tokens);
      return `<h${depth} id="${headingSlug(inner)}">${inner}</h${depth}>\n`;
    },
  },
});

// ---------------------------------------------------------------------------
// Route collection and internal link prefixing
// ---------------------------------------------------------------------------
function collectRoutes(dir, routeBase = '', out = new Set()) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      collectRoutes(join(dir, entry.name), `${routeBase}/${entry.name}`, out);
    } else if (entry.isFile() && entry.name === 'index.html' && routeBase === '') {
      out.add('/');
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      const slug = entry.name.replace(/\.md$/, '');
      const route = slug === 'index' ? (routeBase || '/') : `${routeBase}/${slug}`;
      out.add(route);
    }
  }
  return out;
}

function withPrefix(routePrefix, route) {
  const cleanPrefix = routePrefix.replace(/\/+$/, '');
  if (!cleanPrefix) return route;
  if (route === '/') return `${cleanPrefix}/`;
  return `${cleanPrefix}${route}`;
}

function rewriteInternalLinks(html, routePrefix, knownRoutes) {
  const cleanPrefix = routePrefix.replace(/\/+$/, '');
  if (!cleanPrefix) return html;
  return html.replace(/href="(\/[^"]*)"/g, (match, rawHref) => {
    if (rawHref.startsWith('//') || rawHref.startsWith('/v/')) return match;
    const hashIdx = rawHref.indexOf('#');
    const pathPart = hashIdx === -1 ? rawHref : rawHref.slice(0, hashIdx);
    const hashPart = hashIdx === -1 ? '' : rawHref.slice(hashIdx);
    const normalized = pathPart === '/' ? '/' : pathPart.replace(/\/+$/, '');
    if (!knownRoutes.has(normalized)) return match;
    if (normalized === '/') return `href="${cleanPrefix}/${hashPart}"`;
    const hadTrailingSlash = pathPart.endsWith('/');
    return `href="${cleanPrefix}${normalized}${hadTrailingSlash ? '/' : ''}${hashPart}"`;
  });
}

function canonicalUrlFor(route) {
  if (route === '/') return `${SITE_ORIGIN}/`;
  return `${SITE_ORIGIN}${route.replace(/\/+$/, '')}/`;
}

// ---------------------------------------------------------------------------
// Chrome HTML snippets
// ---------------------------------------------------------------------------
const THEME_TOGGLE = `<button class="theme-toggle" aria-label="Toggle theme">
      <svg class="icon-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>
      <svg class="icon-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/></svg>
    </button>`;

// Hidden until search.js binds it, so a reader without scripts never sees a dead button.
const SEARCH_BUTTON = `<button class="search-trigger" type="button" aria-label="Search docs" aria-keyshortcuts="/ Control+K Meta+K" hidden>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="20" y1="20" x2="16.2" y2="16.2"/></svg>
      <span class="search-trigger-label">Search docs</span>
      <kbd class="search-trigger-kbd">/</kbd>
    </button>`;

const GITHUB_LINK = `<a href="https://github.com/CelsianJs/vura" class="nav-github" target="_blank" rel="noopener" data-lf="nav.github">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z"/></svg>
      GitHub
    </a>`;

function versionLabel(v) {
  return v.status === 'latest' ? `v${v.id} (Latest)` : `v${v.id}`;
}

function targetHrefForVersion(targetVersion, unprefixedRoute) {
  const basePrefix = targetVersion.status === 'latest' ? '' : `/v/${targetVersion.id}`;
  if (targetVersion.routes.has(unprefixedRoute)) {
    return withPrefix(basePrefix, unprefixedRoute);
  }
  const entryRoute = targetVersion.routes.has(DEFAULT_ENTRY_ROUTE) ? DEFAULT_ENTRY_ROUTE : '/';
  return withPrefix(basePrefix, entryRoute);
}

function versionSwitcherHtml(activeVersion, allVersions, unprefixedRoute) {
  const activeLabel = versionLabel(activeVersion);
  const items = allVersions
    .map((v) => {
      const href = targetHrefForVersion(v, unprefixedRoute);
      const isCurrent = v.id === activeVersion.id;
      const label = versionLabel(v);
      return `        <li><a href="${href}" class="version-switcher-option${isCurrent ? ' active' : ''}"${isCurrent ? ' aria-current="true"' : ''}><span>${label}</span><span class="version-exact">v${v.exact}</span></a></li>`;
    })
    .join('\n');

  return `<details class="version-switcher" data-current-version="${activeVersion.id}" data-current-exact="v${activeVersion.exact}">
        <summary class="version-switcher-trigger" aria-label="Documentation version: ${activeLabel}">
          <span class="version-switcher-label">${activeLabel}</span>
          <svg class="version-switcher-chevron" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>
        </summary>
        <ul class="version-switcher-menu" aria-label="Documentation versions">
${items}
        </ul>
      </details>`;
}

function navHtml({ activeVersion, allVersions, routePrefix, unprefixedRoute }) {
  const homeHref = routePrefix ? `${routePrefix}/` : '/';
  const switcher = versionSwitcherHtml(activeVersion, allVersions, unprefixedRoute);
  return `
    <div class="nav-left">
      <a href="${homeHref}" class="nav-logo">
        <span class="logo-name">Vura</span>
      </a>
      ${switcher}
    </div>
    <div class="nav-right">
      ${SEARCH_BUTTON}
      ${GITHUB_LINK}
      ${THEME_TOGGLE}
    </div>
  `;
}

function versionBannerHtml(activeVersion, latestVersion, unprefixedRoute) {
  if (activeVersion.status !== 'archived') return '';
  const target = latestVersion.routes.has(unprefixedRoute)
    ? unprefixedRoute
    : DEFAULT_ENTRY_ROUTE;
  return `<div class="version-banner" role="note" aria-label="Outdated documentation version"><span>You are viewing docs for v${activeVersion.id}. <a href="${target}">View the latest release (v${latestVersion.exact})</a></span></div>`;
}

const FOOTER_INNER = `
    <span>MIT licensed, forever. See <a href="https://github.com/CelsianJs/vura/blob/main/GOVERNANCE.md" target="_blank" rel="noopener">GOVERNANCE.md</a></span>
    <span class="footer-legal"><a href="/terms">Terms</a> · <a href="/privacy">Privacy</a></span>
    <span>Built with <a href="https://whatfw.com">What Framework</a></span>
  `;

function sidebarHtml(activeRoute, routePrefix, docGroups) {
  function renderGroup(items) {
    return items
      .map(([rawHref, label]) => {
        const href = withPrefix(routePrefix, rawHref);
        const active =
          activeRoute === rawHref ||
          (rawHref !== '/' && activeRoute.startsWith(rawHref + '/'));
        return `      <li><a href="${href}"${active ? ' class="active"' : ''}${activeRoute === rawHref ? ' aria-current="page"' : ''}>${label}</a></li>`;
      })
      .join('\n');
  }
  return docGroups
    .map(
      (group) => `
    <div class="sidebar-section">
      <div class="sidebar-heading">${group.label}</div>
      <ul class="sidebar-nav">
${renderGroup(group.items)}
      </ul>
    </div>`
    )
    .join('');
}

// ---------------------------------------------------------------------------
// Little Friend analytics (littlefriend.io): runs on production host only.
// ---------------------------------------------------------------------------
const LITTLE_FRIEND = `<script>
  (function (w, d, host) {
    if (host !== 'vura.io' && host !== 'www.vura.io') return;
    w.lf = w.lf || function () { (w.lf.q = w.lf.q || []).push(arguments); };
    ['lf.js', 'lf-replay.js'].forEach(function (file) {
      var s = d.createElement('script');
      s.src = 'https://cdn.littlefriend.io/' + file;
      s.async = false;
      s.setAttribute('data-site', 'lf_jg7NE1oVlHETc0OHstDeWYRb');
      if (file === 'lf.js') {
        s.setAttribute('data-mode', 'journey');
        s.setAttribute('data-scroll', '');
      }
      d.head.appendChild(s);
    });
    var INSTALL = /^\\s*(\\$\\s*)?((npm|pnpm|yarn|bun)\\s+(create|init|i|install|add)\\b|(npx|bunx|pnpm\\s+dlx)\\s+create-)/;
    d.addEventListener('copy', function () {
      var node = w.getSelection && w.getSelection().anchorNode;
      var el = node && (node.nodeType === 1 ? node : node.parentElement);
      var block = el && el.closest('pre, code');
      if (!block) return;
      var source = block.closest('.hero') ? 'home_hero' : block.classList.contains('install-cmd') ? 'home_cta' : 'docs';
      w.lf('track', INSTALL.test(block.textContent) ? 'install.copy' : 'code.copy', { source: source });
    });
    d.addEventListener('click', function (e) {
      var link = e.target && e.target.closest && e.target.closest('a[href^="https://app.vura.io"]');
      if (link) w.lf('track', 'cta.signup');
    });
  })(window, document, location.hostname);
</script>`;

// ---------------------------------------------------------------------------
// <head> template
// ---------------------------------------------------------------------------
function escapeAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// A page's description is the `<!-- description: ... -->` comment on its first
// line. Without one, the first paragraph stands in, cut at a word near 160
// characters, so a new page never ships without a description.
const DESCRIPTION_COMMENT = /^<!--\s*description:\s*([\s\S]*?)\s*-->[ \t]*\r?\n?/;
function pageDescription(src) {
  const comment = src.match(DESCRIPTION_COMMENT);
  if (comment) return { description: comment[1].replace(/\s+/g, ' '), body: src.slice(comment[0].length) };
  const paragraph = marked.lexer(src).find((token) => token.type === 'paragraph');
  let text = paragraph ? marked.parseInline(paragraph.text).replace(/<[^>]*>/g, '') : '';
  text = text
    .replace(/&(amp|lt|gt|quot|#39);/g, (m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e])
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > 160) text = `${text.slice(0, 157).replace(/\s+\S*$/, '')}...`;
  return { description: text || null, body: src };
}

function headHtml(title, { description, canonical, robots, searchScript = '/search.js' } = {}) {
  const pageTitle = title ? `${title} - Vura` : 'Vura';
  const descTag = description
    ? `\n  <meta name="description" content="${escapeAttr(description)}">`
    : '';
  const robotsTag = robots
    ? `\n  <meta name="robots" content="${robots}">`
    : '';
  const canonicalTag = canonical
    ? `\n  <link rel="canonical" href="${escapeAttr(canonical)}">`
    : '';
  return `<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${pageTitle}</title>${descTag}${robotsTag}${canonicalTag}
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>V</text></svg>">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/styles.css">
  <script src="/theme.js"></script>
  <script src="${searchScript}" defer></script>
${LITTLE_FRIEND}
</head>`;
}

// ---------------------------------------------------------------------------
// Page render via What's renderToString
// ---------------------------------------------------------------------------
function renderDocPage({ title, route, contentHtml, description, activeVersion, latestVersion, allVersions, routePrefix, searchScript }) {
  const nav = renderToString(
    h('nav', {
      class: 'site-nav',
      dangerouslySetInnerHTML: {
        __html: navHtml({ activeVersion, allVersions, routePrefix, unprefixedRoute: route }),
      },
    })
  );
  const banner = versionBannerHtml(activeVersion, latestVersion, route);
  const sidebarInner = sidebarHtml(route, routePrefix, activeVersion.docGroups);
  // Native disclosure keeps every docs destination reachable on narrow screens
  // and with scripting disabled, without adding a second navigation controller.
  const mobileNavigation = `<details class="mobile-docs-nav"><summary>Documentation</summary><nav aria-label="Documentation">${sidebarInner}</nav></details>`;
  const layout = renderToString(
    h('div', { class: 'layout' },
      h('aside', { class: 'sidebar', dangerouslySetInnerHTML: { __html: sidebarInner } }),
      h('div', { class: 'mobile-docs-container', dangerouslySetInnerHTML: { __html: mobileNavigation } }),
      h('main', { class: 'content', dangerouslySetInnerHTML: { __html: contentHtml } })
    )
  );
  const footer = renderToString(
    h('footer', { class: 'site-footer', dangerouslySetInnerHTML: { __html: FOOTER_INNER } })
  );
  const isArchived = activeVersion.status === 'archived';
  const head = headHtml(title, {
    description,
    canonical: isArchived ? undefined : canonicalUrlFor(route),
    robots: isArchived ? 'noindex, follow' : undefined,
    searchScript,
  });
  return `<!DOCTYPE html>
<html lang="en">
${head}
<body${banner ? ' class="has-version-banner"' : ''}>
  ${nav}${banner ? `\n  ${banner}` : ''}
  ${layout}
  ${footer}
</body>
</html>
`;
}

function renderLandingPage({ title, bodyInner, description, activeVersion, latestVersion, allVersions, routePrefix, searchScript }) {
  const nav = renderToString(
    h('nav', {
      class: 'site-nav',
      dangerouslySetInnerHTML: {
        __html: navHtml({ activeVersion, allVersions, routePrefix, unprefixedRoute: '/' }),
      },
    })
  );
  const banner = versionBannerHtml(activeVersion, latestVersion, '/');
  const body = renderToString(
    h('div', { class: 'landing-body', dangerouslySetInnerHTML: { __html: bodyInner } })
  );
  const footer = renderToString(
    h('footer', { class: 'site-footer no-sidebar', dangerouslySetInnerHTML: { __html: FOOTER_INNER } })
  );
  const isArchived = activeVersion.status === 'archived';
  const head = headHtml(title || null, {
    description,
    canonical: isArchived ? undefined : canonicalUrlFor('/'),
    robots: isArchived ? 'noindex, follow' : undefined,
    searchScript,
  });
  return `<!DOCTYPE html>
<html lang="en">
${head}
<body${banner ? ' class="has-version-banner"' : ''}>
  ${nav}${banner ? `\n  ${banner}` : ''}
  ${body}
  ${footer}
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Write helpers (flat Vercel layout and --vura static/ + manifest.json layout)
// ---------------------------------------------------------------------------
function writePage(routePath, html, filePath) {
  const normalizedUrl = routePath === '/' ? '/' : routePath.replace(/\/+$/, '');
  const dir = join(STATIC_DIR, normalizedUrl.replace(/^\//, ''));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), html);
  recordManifest({
    filePath: filePath || `pages${normalizedUrl === '/' ? '/index.html' : normalizedUrl + '.md'}`,
    urlPattern: normalizedUrl,
    mode: 'static',
    hasGetServerData: false,
    config: {},
  });
}

function writeStaticFile(rel, content) {
  const normalized = rel.replace(/^\/+/, '');
  const dest = join(STATIC_DIR, normalized);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, content);
  recordManifest({
    filePath: normalized,
    urlPattern: `/${normalized}`,
    mode: 'static',
    hasGetServerData: false,
    config: { staticKey: normalized },
  });
}

function registerExistingStaticFile(rel) {
  const normalized = rel.replace(/^\/+/, '');
  recordManifest({
    filePath: normalized,
    urlPattern: `/${normalized}`,
    mode: 'static',
    hasGetServerData: false,
    config: { staticKey: normalized },
  });
}

function copyAsset(rel) {
  const src = join(ROOT, rel);
  if (!existsSync(src)) {
    console.warn(`  ! asset not found, skipping: ${rel}`);
    return;
  }
  const dest = join(STATIC_DIR, rel);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
  registerExistingStaticFile(rel);
}

// ---------------------------------------------------------------------------
// Render one version pass (unprefixed latest, /v/<latest> alias, or /v/<archived>)
// ---------------------------------------------------------------------------
function walkVersionPagesSync(dir, routeBase, ctx) {
  let count = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      count += walkVersionPagesSync(join(dir, entry.name), `${routeBase}/${entry.name}`, ctx);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      const slug = entry.name.replace(/\.md$/, '');
      const unprefixedRoute = slug === 'index' ? (routeBase || '/') : `${routeBase}/${slug}`;
      const outRoute = withPrefix(ctx.routePrefix, unprefixedRoute);
      const raw = readFileSync(join(dir, entry.name), 'utf8');
      const { description, body: src } = pageDescription(raw);
      headingIds = new Map();
      const titleMatch = src.match(/^#\s+(.+)$/m);
      const title = titleMatch ? titleMatch[1].trim() : unprefixedRoute.split('/').pop() || 'Vura';
      const parsedHtml = marked.parse(src)
        .replace(/<table\b[^>]*>/g, (table) => `<div class="table-scroll" role="region" aria-label="Scrollable table" tabindex="0">${table}`)
        .replace(/<\/table>/g, '</table></div>');
      const contentHtml = rewriteInternalLinks(parsedHtml, ctx.routePrefix, ctx.activeVersion.routes);
      const html = renderDocPage({
        title,
        route: unprefixedRoute,
        contentHtml,
        description,
        activeVersion: ctx.activeVersion,
        latestVersion: ctx.latestVersion,
        allVersions: ctx.allVersions,
        routePrefix: ctx.routePrefix,
        searchScript: ctx.searchScript,
      });
      writePage(outRoute, html, `${ctx.sourcePrefix}${unprefixedRoute}.md`);
      writeStaticFile(`${outRoute.replace(/^\//, '')}.md`, raw);
      count++;
      console.log(`  ✓ ${outRoute}`);
    }
  }
  return count;
}

async function buildVersionTarget({ activeVersion, latestVersion, allVersions, routePrefix }) {
  const cleanPrefix = routePrefix.replace(/\/+$/, '');
  const searchScript = cleanPrefix ? `${cleanPrefix}/search.js` : '/search.js';
  const sourcePrefix = activeVersion.status === 'latest'
    ? 'pages'
    : `versions/${activeVersion.id}/pages`;

  let count = 0;

  // Landing page for this version target
  const landingPath = join(activeVersion.pagesDir, 'index.html');
  if (existsSync(landingPath)) {
    const rawSrc = readFileSync(landingPath, 'utf8');
    const src = rewriteInternalLinks(rawSrc, cleanPrefix, activeVersion.routes);
    const h1Match = rawSrc.match(/<h1[^>]*>([\s\S]*?)<\/h1>/);
    // Strip tags repeatedly until stable (CodeQL js/incomplete-multi-character-sanitization).
    let titleText = h1Match ? h1Match[1] : '';
    for (let prev; titleText !== prev; ) {
      prev = titleText;
      titleText = titleText.replace(/<[^>]*>/g, '');
    }
    const pageTitle = titleText.trim() || null;
    const html = renderLandingPage({
      title: pageTitle === 'Vura' ? null : pageTitle,
      bodyInner: src,
      description: 'Static pages, cached SSR, typed APIs, websockets, and background tasks in one project. Self-host anywhere or deploy in one command. MIT, forever.',
      activeVersion,
      latestVersion,
      allVersions,
      routePrefix: cleanPrefix,
      searchScript,
    });
    const landingTitle = activeVersion.status === 'archived'
      ? `Vura v${activeVersion.id}: The framework for apps that outgrow serverless`
      : 'Vura: The framework for apps that outgrow serverless';
    const finalHtml = html.replace(/<title>[^<]*<\/title>/, `<title>${landingTitle}</title>`);
    const landingRoute = cleanPrefix || '/';
    writePage(landingRoute, finalHtml, `${sourcePrefix}/index.html`);
    count++;
    console.log(`  ✓ ${landingRoute === '/' ? '/' : `${landingRoute}/`}  (landing, v${activeVersion.id})`);
  }

  // Markdown pages for this version target
  count += walkVersionPagesSync(activeVersion.pagesDir, '', {
    activeVersion,
    latestVersion,
    allVersions,
    routePrefix: cleanPrefix,
    searchScript,
    sourcePrefix,
  });

  // Agent feeds: llms.txt and llms-full.txt for this version target
  const llmsPrefix = cleanPrefix ? `${cleanPrefix.replace(/^\//, '')}/` : '';
  const llmsTxt = generateLlmsTxt({
    version: activeVersion,
    versions: allVersions,
    docGroups: activeVersion.docGroups,
    pagesDir: activeVersion.pagesDir,
    routePrefix: cleanPrefix,
  });
  const llmsFullTxt = generateLlmsFullTxt({
    version: activeVersion,
    docGroups: activeVersion.docGroups,
    pagesDir: activeVersion.pagesDir,
    routePrefix: cleanPrefix,
  });
  writeStaticFile(`${llmsPrefix}llms.txt`, llmsTxt);
  writeStaticFile(`${llmsPrefix}llms-full.txt`, llmsFullTxt);

  // Per-version search index and browser script
  const searchResult = await runDocsSearch({
    staticDir: STATIC_DIR,
    groups: activeVersion.docGroups,
    routePrefix: cleanPrefix,
    versionId: activeVersion.id,
    versionExact: activeVersion.exact,
    syncHeadband: cleanPrefix === '',
    useHeadbandKey: cleanPrefix === '',
  });
  registerExistingStaticFile(searchResult.scriptRel);
  registerExistingStaticFile(searchResult.indexRel);

  return count;
}

// ---------------------------------------------------------------------------
// Load all configured versions (latest + archived snapshots)
// ---------------------------------------------------------------------------
const versionsConfig = readVersionsConfig();
const loadedVersions = [];

for (const entry of versionsConfig.versions) {
  if (entry.status === 'latest') {
    const pagesDir = join(ROOT, 'pages');
    loadedVersions.push({
      ...entry,
      pagesDir,
      docGroups: LATEST_DOC_GROUPS,
      routes: collectRoutes(pagesDir),
    });
  } else {
    const versionDir = join(ROOT, 'versions', entry.id);
    const pagesDir = join(versionDir, 'pages');
    const navPath = join(versionDir, 'nav.mjs');
    if (!existsSync(pagesDir) || !existsSync(navPath)) {
      throw new Error(`docs-site build: archived version "${entry.id}" is missing pages/ or nav.mjs under ${versionDir}`);
    }
    const navMod = await import(pathToFileURL(navPath).href);
    loadedVersions.push({
      ...entry,
      pagesDir,
      docGroups: navMod.DOC_GROUPS,
      routes: collectRoutes(pagesDir),
    });
  }
}

const latestVersion = loadedVersions.find((v) => v.status === 'latest');

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------
rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

for (const a of ['styles.css', 'theme.js']) copyAsset(a);
console.log('✓ assets copied');

let total = 0;

// 1. Canonical unprefixed latest release (default)
total += await buildVersionTarget({
  activeVersion: latestVersion,
  latestVersion,
  allVersions: loadedVersions,
  routePrefix: '',
});

// 2. Version-prefixed current-minor alias (/v/<latest>/..., canonical -> unprefixed latest)
total += await buildVersionTarget({
  activeVersion: latestVersion,
  latestVersion,
  allVersions: loadedVersions,
  routePrefix: `/v/${latestVersion.id}`,
});

// 3. Archived minor snapshots (/v/<id>/..., noindex + sticky outdated banner)
for (const archived of loadedVersions.filter((v) => v.status === 'archived')) {
  total += await buildVersionTarget({
    activeVersion: archived,
    latestVersion,
    allVersions: loadedVersions,
    routePrefix: `/v/${archived.id}`,
  });
}

// Vura Platform artifact: emit the route manifest the deploy pipeline reads.
if (VURA) {
  const manifest = {
    api: [],
    pages: manifestPages,
    layouts: [],
    timestamp: new Date().toISOString(),
  };
  writeFileSync(join(DIST, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`  ✓ manifest.json (${manifestPages.length} static routes)`);
}

console.log(`\nbuilt ${total} page(s) across ${loadedVersions.length} version(s) -> ${VURA ? `${DIST} (static/ + manifest.json)` : DIST}`);
