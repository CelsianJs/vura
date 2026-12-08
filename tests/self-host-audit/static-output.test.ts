/**
 * "Static pages ship zero framework JavaScript" (CLAIMS.md rows 4 and 22),
 * asserted against a real build instead of re-checked by hand.
 *
 * Both rows sat at `planned (CI assertion not yet wired)` since June, with a
 * manual re-verification noted against 0.4.0. This is the assertion they were
 * waiting for, run on every commit as part of the self-host audit.
 *
 * The claim is about JavaScript, not about script tags. A static page with a
 * loader emits `<script id="__VURA_LOADER__" type="application/json">`, which
 * the browser parses as data and never executes, so the assertion allows that
 * one type and nothing else.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { scaffoldAndBuild, buildVariant, pageModules } from './helpers.js';

let app: Awaited<ReturnType<typeof scaffoldAndBuild>>;

beforeAll(async () => {
  app = await scaffoldAndBuild();
}, 300_000);

/** Every `<script …>` open tag in a document, with its attributes. */
function scriptTags(html: string): string[] {
  return html.match(/<script\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi) ?? [];
}

function isJsonDataScript(tag: string): boolean {
  const attributes = new Map<string, string>();
  for (const match of tag.slice(7, -1).matchAll(/([^\t\n\f\r =<>/'"]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r "'=<>`]+)))?/g)) {
    const name = match[1].toLowerCase();
    if (!attributes.has(name)) attributes.set(name, match[2] ?? match[3] ?? match[4] ?? '');
  }
  return !attributes.has('src') && /^[\t\n\f\r ]*application\/json[\t\n\f\r ]*$/.test(attributes.get('type')?.toLowerCase() ?? '');
}

describe('static-output assertion controls', () => {
  it('uses HTML ASCII whitespace rather than JavaScript Unicode whitespace', () => {
    for (const whitespace of ['\u00a0', '\u000b']) {
      expect(isJsonDataScript(`<script type${whitespace}="application/json">`)).toBe(false);
      expect(isJsonDataScript(`<script type="${whitespace}application/json">`)).toBe(false);
      expect(isJsonDataScript(`<script type="application/json${whitespace}">`)).toBe(false);
    }
    expect(isJsonDataScript('<script type="\t application/json \r\n\f">')).toBe(true);
  });

  it('detects uppercase and mixed-case executable script tags', () => {
    expect(scriptTags('<SCRIPT SRC="evil.js"></SCRIPT><ScRiPt>run()</ScRiPt>')).toEqual([
      '<SCRIPT SRC="evil.js">', '<ScRiPt>',
    ]);
  });

  it('allows only exact JSON data scripts, not lookalike attributes or executable controls', () => {
    expect(isJsonDataScript('<SCRIPT TYPE="application/json" id="__VURA_LOADER__">')).toBe(true);
    for (const tag of [
      '<SCRIPT SRC="evil.js">', '<script data-type="application/json">',
      '<script type="application/json-evil">', '<script type="application/json" src="evil.js">',
      '<script type="text/javascript" type="application/json">',
      '<script title=\'type="application/json"\'>',
    ]) expect(isJsonDataScript(tag), tag).toBe(false);
    expect(scriptTags('<script title="a > b" type="application/json">')).toHaveLength(1);
  });
});

function staticPage(...segments: string[]): string {
  const path = join(app.dir, 'dist', 'static', ...segments);
  expect(existsSync(path), `${segments.join('/')} should exist`).toBe(true);
  return readFileSync(path, 'utf8');
}

describe('S1: static pages ship zero framework JavaScript', () => {
  it('a static page references no browser bundle', () => {
    // `_then/` is where every client and hybrid bundle is emitted, so one
    // reference to it is one bundle the visitor has to download.
    expect(staticPage('index.html')).not.toContain('_then/');
    expect(staticPage('loaders', 'prebuilt', 'index.html')).not.toContain('_then/');
  });

  it('a static page carries no executable script tag', () => {
    for (const html of [staticPage('index.html'), staticPage('loaders', 'prebuilt', 'index.html')]) {
      for (const tag of scriptTags(html)) {
        expect(isJsonDataScript(tag), `unexpected executable script tag: ${tag}`).toBe(true);
      }
    }
  });

  it('a static page still renders its content, so "zero JS" is not "zero page"', () => {
    // A blank document would pass both assertions above.
    expect(staticPage('index.html')).toContain('<div id="app">');
    expect(staticPage('loaders', 'prebuilt', 'index.html')).toContain('BUILD-TIME-DATA');
  });

  it('client and hybrid pages DO ship a bundle, so the assertion above has teeth', () => {
    // If `_then/` stopped being emitted altogether the static assertions would
    // pass for the wrong reason.
    expect(staticPage('widget', 'index.html')).toContain('_then/');
    expect(staticPage('mixed', 'index.html')).toContain('_then/');
  });
});

describe('S2: the build ships only the bundles it emitted', () => {
  it('every file under _then/pages is referenced by a page', () => {
    // Bundle names carry a content hash, so editing a page emits a new name
    // and orphans the old one. Nothing removed those, so `dist/` grew with
    // every incremental build and the dead copies shipped to whatever the
    // project deployed to.
    const root = join(app.dir, 'dist', 'static', '_then', 'pages');
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)],
      );
    const bundles = walk(root).map((f) => f.slice(root.length + 1).replace(/\\/g, '/'));
    expect(bundles.length).toBeGreaterThan(0);

    // Collect every /_then/pages/... reference across the built HTML.
    const htmlRoot = join(app.dir, 'dist', 'static');
    const walkHtml = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? (e.name === '_then' ? [] : walkHtml(join(d, e.name)))
          : e.name.endsWith('.html')
            ? [join(d, e.name)]
            : [],
      );
    const referenced = new Set<string>();
    for (const f of walkHtml(htmlRoot)) {
      for (const m of readFileSync(f, 'utf8').matchAll(/\/_then\/pages\/([^"']+)/g)) {
        referenced.add(m[1]);
      }
    }

    // A brotli or gzip copy ships with the bundle it compresses, so it is an
    // orphan exactly when that bundle is.
    const orphans = bundles.filter((b) => !referenced.has(b.replace(/\.(br|gz)$/, '')));
    expect(orphans, `orphaned bundles left in dist: ${orphans.join(', ')}`).toEqual([]);
    // Precompression skips a file under 1 KiB (the saving is below one
    // packet), and a split build emits chunks that small.
    for (const b of referenced) {
      if (statSync(join(root, b)).size >= 1024) {
        expect(bundles, `compressed copies of ${b}`).toEqual(expect.arrayContaining([b, `${b}.br`, `${b}.gz`]));
      } else {
        expect(bundles, `${b} is under 1 KiB`).toContain(b);
        expect(bundles, `${b} is under 1 KiB`).not.toEqual(expect.arrayContaining([`${b}.br`]));
      }
    }
  });
});

describe('S3: with build.splitting, a page preloads exactly the modules its bundle imports', () => {
  let split: { dir: string };
  beforeAll(async () => {
    split = await buildVariant(app, '{ build: { splitting: true } }');
  }, 120_000);

  it('the default build writes no shared chunks and no modulepreload', () => {
    expect(existsSync(join(app.dir, 'dist', 'static', '_then', 'pages', '_chunks'))).toBe(false);
    for (const page of ['widget', 'mixed', 'todos', 'todos-node16', 'loaders/island']) {
      const html = staticPage(...page.split('/'), 'index.html');
      expect(html, page).not.toContain('modulepreload');
      expect([...pageModules(app.dir, `/${page}`).keys()], page).toHaveLength(1);
    }
  });

  it('lists each imported chunk as a modulepreload, and nothing else', () => {
    // A split build moves shared code into chunks the entry imports. Without a
    // modulepreload for each, the browser finds them only after downloading
    // and parsing the entry: one extra round trip per level of imports.
    let chunks = 0;
    for (const page of ['/widget', '/mixed', '/todos', '/todos-node16', '/loaders/island']) {
      const html = readFileSync(join(split.dir, 'dist', 'static', page.slice(1), 'index.html'), 'utf8');
      const scripts = [...html.matchAll(/<script type="module" src="(\/_then\/[^"]+)"/g)].map(m => m[1]);
      const preloads = [...html.matchAll(/<link rel="modulepreload" href="([^"]+)">/g)].map(m => m[1]);
      const imported = [...pageModules(split.dir, page).keys()].filter(url => !scripts.includes(url));
      expect(scripts, page).toHaveLength(1);
      expect(new Set(preloads).size, `${page} lists a preload twice`).toBe(preloads.length);
      expect([...preloads].sort(), page).toEqual([...imported].sort());
      chunks += imported.length;
    }
    // Five client and hybrid pages share What Framework, so a split build has
    // chunks to preload. Zero would pass the equality above for nothing.
    expect(chunks).toBeGreaterThan(0);
  });
});

describe('S3: a page sets its document language and direction', () => {
  it('a prerendered page writes its own lang and dir on <html>', () => {
    expect(staticPage('loaders', 'prebuilt', 'index.html')).toContain('<html lang="ar" dir="rtl">');
  });

  it('a page that sets neither keeps lang="en" and writes no dir', () => {
    expect(staticPage('index.html')).toContain('<html lang="en">');
  });
});
