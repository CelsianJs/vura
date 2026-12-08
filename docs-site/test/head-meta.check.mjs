import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const versions = JSON.parse(readFileSync(fileURLToPath(new URL('../versions.json', import.meta.url)), 'utf8'));
const latestPrefix = `/v/${versions.latest}/`;
const archivedPrefixes = versions.versions
  .filter((v) => v.status === 'archived')
  .map((v) => `/v/${v.id}/`);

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

function versionTreeOf(route) {
  const m = route.match(/^\/v\/([^/]+)\//);
  return m ? `v/${m[1]}` : 'latest';
}

function decode(value) {
  return value.replace(/&(amp|lt|gt|quot|#39);/g, (m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]);
}

const pages = documents(dist).map((path) => ({ path, route: routeOf(path), html: readFileSync(path, 'utf8') }));

test('every latest page and alias has exactly one canonical link, and archived pages carry noindex', () => {
  assert.ok(pages.length >= 30, 'build the complete site before checking head metadata');
  for (const { route, html } of pages) {
    const isArchived = archivedPrefixes.some((prefix) => route.startsWith(prefix));
    const links = [...html.matchAll(/<link rel="canonical" href="([^"]*)">/g)];
    if (isArchived) {
      assert.equal(links.length, 0, `${route}: archived page must not emit canonical`);
      assert.match(html, /<meta name="robots" content="noindex, follow">/, `${route}: archived page must carry noindex, follow`);
      continue;
    }
    assert.equal(links.length, 1, `${route}: expected one canonical link`);
    assert.equal([...html.matchAll(/rel="canonical"/g)].length, 1, `${route}: duplicate canonical`);
    const href = links[0][1];
    const expectedRoute = route.startsWith(latestPrefix) ? `/${route.slice(latestPrefix.length)}` : route;
    // vercel.json has trailingSlash: true; a canonical without the slash names a redirect.
    assert.equal(href, `https://vura.io${expectedRoute}`, `${route}: canonical must be the trailing-slash latest URL on vura.io`);
    assert.ok(existsSync(join(dist, ...expectedRoute.split('/').filter(Boolean), 'index.html')), `${route}: canonical target is not built`);
  }
});

test('every page has exactly one description of its own within its version tree, sized for a search result', () => {
  const seenByTree = new Map();
  for (const { route, html } of pages) {
    const isArchived = archivedPrefixes.some((prefix) => route.startsWith(prefix));
    const metas = [...html.matchAll(/<meta name="description" content="([^"]*)">/g)];
    assert.equal(metas.length, 1, `${route}: expected one meta description`);
    assert.equal([...html.matchAll(/name="description"/g)].length, 1, `${route}: duplicate description`);
    const description = decode(metas[0][1]);
    if (isArchived) {
      assert.ok(description.length > 0 && description.length <= 160, `${route}: archived description is ${description.length} characters: ${description}`);
    } else {
      assert.ok(description.length >= 50 && description.length <= 160, `${route}: description is ${description.length} characters: ${description}`);
    }
    const tree = versionTreeOf(route);
    if (!seenByTree.has(tree)) seenByTree.set(tree, new Map());
    const seen = seenByTree.get(tree);
    assert.ok(!seen.has(description), `${route}: same description as ${seen.get(description)}`);
    seen.set(description, route);
    assert.doesNotMatch(html, /<!--\s*description:/, `${route}: the description comment leaked into the page`);
  }
});
