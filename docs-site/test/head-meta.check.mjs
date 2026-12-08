import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));

function documents(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? documents(path) : entry.name === 'index.html' ? [path] : [];
  });
}

function routeOf(path) {
  const rel = relative(dist, path).split(sep).slice(0, -1).join('/');
  return rel ? `/${rel}/` : '/';
}

function decode(value) {
  return value.replace(/&(amp|lt|gt|quot|#39);/g, (m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]);
}

const pages = documents(dist).map((path) => ({ path, route: routeOf(path), html: readFileSync(path, 'utf8') }));

test('every page has exactly one canonical link, naming the URL that answers 200', () => {
  assert.ok(pages.length >= 30, 'build the complete site before checking head metadata');
  for (const { route, html } of pages) {
    const links = [...html.matchAll(/<link rel="canonical" href="([^"]*)">/g)];
    assert.equal(links.length, 1, `${route}: expected one canonical link`);
    assert.equal([...html.matchAll(/rel="canonical"/g)].length, 1, `${route}: duplicate canonical`);
    const href = links[0][1];
    // vercel.json has trailingSlash: true; a canonical without the slash names a redirect.
    assert.equal(href, `https://vura.io${route}`, `${route}: canonical must be the trailing-slash URL on vura.io`);
    assert.ok(existsSync(join(dist, ...route.split('/').filter(Boolean), 'index.html')), `${route}: canonical target is not built`);
  }
});

test('every page has exactly one description of its own, sized for a search result', () => {
  const seen = new Map();
  for (const { route, html } of pages) {
    const metas = [...html.matchAll(/<meta name="description" content="([^"]*)">/g)];
    assert.equal(metas.length, 1, `${route}: expected one meta description`);
    assert.equal([...html.matchAll(/name="description"/g)].length, 1, `${route}: duplicate description`);
    const description = decode(metas[0][1]);
    assert.ok(description.length >= 50 && description.length <= 160, `${route}: description is ${description.length} characters: ${description}`);
    assert.ok(!seen.has(description), `${route}: same description as ${seen.get(description)}`);
    seen.set(description, route);
    assert.doesNotMatch(html, /<!--\s*description:/, `${route}: the description comment leaked into the page`);
  }
});
