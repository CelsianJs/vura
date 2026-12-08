// vura.io static build — rendered through What Framework (what-server's
// renderToString). Chrome (head/nav/sidebar/footer) is authored as What;
// page content comes from Markdown in pages/**/*.md → marked.parse.
// Landing page (pages/index.html) is raw HTML wrapped in nav+footer chrome.
//
// Two output shapes:
//   default        → dist/<clean-route>/index.html  (flat; served by Vercel — vura.io)
//   --vura flag    → dist/static/<clean-route>/index.html + dist/manifest.json
//                    (the Vura Platform artifact shape ingested by `vura deploy`;
//                     the platform serves R2 static files from dist/static/** and
//                     reads routes from manifest.json — see adapter-vura deployToVura)
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  rmSync,
  copyFileSync,
  readdirSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToString } from 'what-framework/server';
import { h } from 'what-framework';
import { marked } from 'marked';
import { DOC_GROUPS, LADDER, REFERENCE, SELF_HOST, PLATFORM } from './nav.mjs';
import { runDocsSearch } from './search/build-step.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const DIST = join(ROOT, 'dist');

// When building the Vura Platform artifact (`node build.mjs --vura`), static
// files live under dist/static/ and we emit a dist/manifest.json describing
// every route. The default (Vercel/vura.io) build stays flat in dist/.
const VURA = process.argv.includes('--vura') || process.env.VURA_BUILD === '1';
const STATIC_DIR = VURA ? join(DIST, 'static') : DIST;

// Collected route entries for the Vura manifest. Each `write()` pushes a page
// entry; assets are appended before the manifest is emitted.
const manifestPages = [];

// ---------------------------------------------------------------------------
// Version — read from monorepo source of truth at build time so the nav
// badge never drifts from the released package.
// ---------------------------------------------------------------------------
function readVersion() {
  const candidates = [
    join(ROOT, '..', 'packages', 'core', 'package.json'),          // monorepo source of truth
    join(ROOT, 'node_modules', '@celsian', 'vura-core', 'package.json'), // npm pkg fallback
    join(ROOT, 'node_modules', 'what-framework', 'package.json'),   // last resort
  ];
  for (const p of candidates) {
    try {
      const { version } = JSON.parse(readFileSync(p, 'utf8'));
      if (version) return version;
    } catch { /* try next */ }
  }
  throw new Error(
    'docs-site build: could not resolve vura version — check packages/core/package.json'
  );
}
const VERSION = readVersion();
const BADGE = `v${VERSION}`;

// ---------------------------------------------------------------------------
// Sidebar nav data
// ---------------------------------------------------------------------------
// The sidebar's pages live in nav.mjs, which the docs search reads too.

// Headings get GitHub-style ids, so "#factory-helpers" links land and the docs
// search can open a section. Ids are unique per page: a repeat gets "-1", "-2".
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
  // Like GitHub's slugger: a taken id gets the next free "-n", whatever took it.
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
// Chrome HTML snippets
// ---------------------------------------------------------------------------
const THEME_TOGGLE = `<button class="theme-toggle" aria-label="Toggle theme">
      <svg class="icon-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>
      <svg class="icon-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/></svg>
    </button>`;

// Hidden until /search.js binds it, so a reader without scripts never sees a dead button.
const SEARCH_BUTTON = `<button class="search-trigger" type="button" aria-label="Search docs" aria-keyshortcuts="/ Control+K Meta+K" hidden>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="20" y1="20" x2="16.2" y2="16.2"/></svg>
      <span class="search-trigger-label">Search docs</span>
      <kbd class="search-trigger-kbd">/</kbd>
    </button>`;

const GITHUB_LINK = `<a href="https://github.com/CelsianJs/vura" class="nav-github" target="_blank" rel="noopener" data-lf="nav.github">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z"/></svg>
      GitHub
    </a>`;

function navHtml() {
  return `
    <div class="nav-left">
      <a href="/" class="nav-logo">
        <span class="logo-name">Vura</span>
        <span class="logo-badge">${BADGE}</span>
      </a>
    </div>
    <div class="nav-right">
      ${SEARCH_BUTTON}
      ${GITHUB_LINK}
      ${THEME_TOGGLE}
    </div>
  `;
}

const FOOTER_INNER = `
    <span>MIT licensed — forever. See <a href="https://github.com/CelsianJs/vura/blob/main/GOVERNANCE.md" target="_blank" rel="noopener">GOVERNANCE.md</a></span>
    <span class="footer-legal"><a href="/terms">Terms</a> · <a href="/privacy">Privacy</a></span>
    <span>Built with <a href="https://whatfw.com">What Framework</a></span>
  `;

function sidebarHtml(activePath) {
  function renderGroup(items) {
    return items
      .map(([href, label]) => {
        const active =
          activePath === href ||
          (href !== '/' && activePath.startsWith(href + '/'));
        return `      <li><a href="${href}"${active ? ' class="active"' : ''}${activePath === href ? ' aria-current="page"' : ''}>${label}</a></li>`;
      })
      .join('\n');
  }
  return `
    <div class="sidebar-section">
      <div class="sidebar-heading">Ladder</div>
      <ul class="sidebar-nav">
${renderGroup(LADDER)}
      </ul>
    </div>
    <div class="sidebar-section">
      <div class="sidebar-heading">Reference</div>
      <ul class="sidebar-nav">
${renderGroup(REFERENCE)}
      </ul>
    </div>
    <div class="sidebar-section">
      <div class="sidebar-heading">Self-host</div>
      <ul class="sidebar-nav">
${renderGroup(SELF_HOST)}
      </ul>
    </div>
    <div class="sidebar-section">
      <div class="sidebar-heading">Vura Platform</div>
      <ul class="sidebar-nav">
${renderGroup(PLATFORM)}
      </ul>
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Little Friend analytics (littlefriend.io): journey mode with session replay
// and scroll depth. The site key is public. Everything below runs only on
// the production host, so previews, local builds and the --vura artifact served
// elsewhere send nothing. Copies send which kind of block was copied, never its
// text; a click on a link into the dashboard is the signup handoff.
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
const SITE_ORIGIN = 'https://vura.io';

// vercel.json sets trailingSlash: true, so /reference/config 308s to
// /reference/config/. The canonical names the URL that actually answers 200.
function canonicalUrl(route) {
  return route === '/' ? `${SITE_ORIGIN}/` : `${SITE_ORIGIN}${route}/`;
}

function escapeAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// A page's description is the `<!-- description: … -->` comment on its first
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
  if (text.length > 160) text = `${text.slice(0, 157).replace(/\s+\S*$/, '')}…`;
  return { description: text || null, body: src };
}

function headHtml(title, { description, canonical } = {}) {
  const pageTitle = title ? `${title} — Vura` : 'Vura';
  const descTag = description
    ? `\n  <meta name="description" content="${escapeAttr(description)}">`
    : '';
  const canonicalTag = canonical
    ? `\n  <link rel="canonical" href="${escapeAttr(canonical)}">`
    : '';
  return `<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${pageTitle}</title>${descTag}${canonicalTag}
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>V</text></svg>">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/styles.css">
  <script src="/theme.js"></script>
  <script src="/search.js" defer></script>
${LITTLE_FRIEND}
</head>`;
}

// ---------------------------------------------------------------------------
// Page render via What's renderToString
// ---------------------------------------------------------------------------
function renderDocPage({ title, route, contentHtml, description }) {
  const nav = renderToString(
    h('nav', { class: 'site-nav', dangerouslySetInnerHTML: { __html: navHtml() } })
  );
  const sidebarInner = sidebarHtml(route);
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
  return `<!DOCTYPE html>
<html lang="en">
${headHtml(title, { description, canonical: canonicalUrl(route) })}
<body>
  ${nav}
  ${layout}
  ${footer}
</body>
</html>
`;
}

function renderLandingPage({ title, bodyInner, description, canonical }) {
  const nav = renderToString(
    h('nav', { class: 'site-nav', dangerouslySetInnerHTML: { __html: navHtml() } })
  );
  const body = renderToString(
    h('div', { class: 'landing-body', dangerouslySetInnerHTML: { __html: bodyInner } })
  );
  const footer = renderToString(
    h('footer', { class: 'site-footer no-sidebar', dangerouslySetInnerHTML: { __html: FOOTER_INNER } })
  );
  return `<!DOCTYPE html>
<html lang="en">
${headHtml(title || null, { description, canonical })}
<body>
  ${nav}
  ${body}
  ${footer}
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Write helper: <static-root>/<route>/index.html
// Also records a static page entry for the Vura manifest. The platform's
// getStaticKey derives `<route>/index.html` (root → index.html) from the
// urlPattern — matching this directory-index layout exactly.
// ---------------------------------------------------------------------------
function write(routePath, html, filePath) {
  const dir = join(STATIC_DIR, routePath.replace(/^\//, ''));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), html);
  manifestPages.push({
    filePath: filePath || `pages${routePath === '/' ? '/index.html' : routePath + '.md'}`,
    urlPattern: routePath,
    mode: 'static',
    hasGetServerData: false,
    config: {},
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
  // Assets are not directory-index pages: the platform 404s any path without an
  // explicit route, so register each asset with an exact staticKey.
  manifestPages.push({
    filePath: rel,
    urlPattern: `/${rel}`,
    mode: 'static',
    hasGetServerData: false,
    config: { staticKey: rel },
  });
}

// ---------------------------------------------------------------------------
// Synchronous recursive walk of pages/
// ---------------------------------------------------------------------------
function walkPagesSync(dir, routeBase) {
  let count = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      count += walkPagesSync(join(dir, entry.name), `${routeBase}/${entry.name}`);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      const slug = entry.name.replace(/\.md$/, '');
      const route = slug === 'index' ? (routeBase || '/') : `${routeBase}/${slug}`;
      const { description, body: src } = pageDescription(readFileSync(join(dir, entry.name), 'utf8'));
      headingIds = new Map();
      // Extract title from first h1
      const titleMatch = src.match(/^#\s+(.+)$/m);
      const title = titleMatch ? titleMatch[1].trim() : route.split('/').pop() || 'Vura';
      const contentHtml = marked.parse(src)
        .replace(/<table\b[^>]*>/g, (table) => `<div class="table-scroll" role="region" aria-label="Scrollable table" tabindex="0">${table}`)
        .replace(/<\/table>/g, '</table></div>');
      const html = renderDocPage({ title, route, contentHtml, description });
      write(route, html);
      count++;
      console.log(`  ✓ ${route}`);
    }
  }
  return count;
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------
rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

for (const a of ['styles.css', 'theme.js']) copyAsset(a);
console.log('✓ assets copied');

let total = 0;
const PAGES_DIR = join(ROOT, 'pages');

// Landing page — raw HTML, nav+footer chrome only (no sidebar)
const landingPath = join(PAGES_DIR, 'index.html');
if (existsSync(landingPath)) {
  const src = readFileSync(landingPath, 'utf8');
  const h1Match = src.match(/<h1[^>]*>([\s\S]*?)<\/h1>/);
  // Strip tags repeatedly until stable: a single pass can leave a re-assembled
  // tag behind (e.g. "<scr<b>ipt") — CodeQL js/incomplete-multi-character-sanitization.
  let titleText = h1Match ? h1Match[1] : '';
  for (let prev; titleText !== prev; ) {
    prev = titleText;
    titleText = titleText.replace(/<[^>]*>/g, '');
  }
  const pageTitle = titleText.trim() || null;
  const html = renderLandingPage({
    title: pageTitle === 'Vura' ? null : pageTitle,
    bodyInner: src,
    // Landing-page head metadata (Task 3).
    // Title is handled separately above via h1 extraction; title tag is set
    // explicitly below via the full sentence form so it differs from the h1.
    description: 'Static pages, cached SSR, typed APIs, websockets, and background tasks in one project. Self-host anywhere or deploy in one command. MIT, forever.',
    canonical: canonicalUrl('/'),
  });
  // Override title to the full sentence form required by Task 3.
  const finalHtml = html.replace(
    /<title>[^<]*<\/title>/,
    '<title>Vura — The framework for apps that outgrow serverless</title>',
  );
  write('/', finalHtml);
  total++;
  console.log('  ✓ /  (landing)');
}

// Markdown pages
total += walkPagesSync(PAGES_DIR, '');

// Docs search: writes /search.js, and on a production build syncs the Headband
// index (search/build-step.mjs). It never fails the build.
await runDocsSearch({ staticDir: STATIC_DIR, groups: DOC_GROUPS });
manifestPages.push({
  filePath: 'search.js',
  urlPattern: '/search.js',
  mode: 'static',
  hasGetServerData: false,
  config: { staticKey: 'search.js' },
});

// Vura Platform artifact: emit the route manifest the deploy pipeline reads.
// Pure-static site → no api/hot/serverless routes, no layouts.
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

console.log(`\nbuilt ${total} page(s) → ${VURA ? 'dist/ (static/ + manifest.json)' : 'dist/'}`);
