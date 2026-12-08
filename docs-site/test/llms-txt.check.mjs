// The built site serves llms.txt, llms-full.txt, versioned /v/<id>/llms.txt
// feeds, and the Markdown page each link names.
// Run after a build: node --test docs-site/test/llms-txt.check.mjs
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const dist = join(ROOT, 'dist');
const versions = JSON.parse(readFileSync(join(ROOT, 'versions.json'), 'utf8'));

test('dist/llms.txt matches docs-site/llms.txt and dist/llms-full.txt is built', () => {
  const built = readFileSync(join(dist, 'llms.txt'), 'utf8');
  assert.equal(built, readFileSync(join(ROOT, 'llms.txt'), 'utf8'));
  assert.ok(built.includes(`v${versions.latestExact}`), 'llms.txt must include exact latest version');
  assert.ok(existsSync(join(dist, 'llms-full.txt')), 'dist/llms-full.txt is missing');
  const full = readFileSync(join(dist, 'llms-full.txt'), 'utf8');
  assert.ok(full.includes(`Vura v${versions.latestExact}`), 'llms-full.txt must include exact latest version');
  assert.ok(full.length > 50_000, 'llms-full.txt should contain concatenated docs markdown');
});

test('every llms.txt link exists in dist, with exact Markdown sources for .md links', () => {
  const urls = [...readFileSync(join(dist, 'llms.txt'), 'utf8').matchAll(/\]\((https:\/\/vura\.io\/[^)\s]+)\)/g)].map((m) => m[1]);
  assert.ok(urls.length > 20);
  for (const url of urls) {
    const pathname = new URL(url).pathname;
    const builtPath = join(dist, pathname.replace(/^\//, ''));
    assert.ok(existsSync(builtPath), `${pathname} is not in dist/`);
    if (pathname.endsWith('.md')) {
      const route = pathname.replace(/\.md$/, '');
      const source = [join(ROOT, `pages${route}.md`), join(ROOT, `pages${route}/index.md`)].find((file) => existsSync(file));
      assert.ok(source, `source for ${pathname} not found`);
      assert.equal(readFileSync(builtPath, 'utf8'), readFileSync(source, 'utf8'), pathname);
    }
  }
});

test('every archived version serves /v/<id>/llms.txt with valid archived Markdown sources', () => {
  for (const v of versions.versions.filter((entry) => entry.status === 'archived')) {
    const feedPath = join(dist, 'v', v.id, 'llms.txt');
    assert.ok(existsSync(feedPath), `/v/${v.id}/llms.txt is missing`);
    const feed = readFileSync(feedPath, 'utf8');
    assert.ok(feed.includes(`v${v.exact}`), `/v/${v.id}/llms.txt must include exact version v${v.exact}`);
    assert.ok(feed.includes('https://vura.io/llms.txt'), `/v/${v.id}/llms.txt must link back to latest llms.txt`);
    const urls = [...feed.matchAll(/\]\((https:\/\/vura\.io\/[^)\s]+)\)/g)].map((m) => m[1]);
    const mdUrls = urls.filter((u) => u.endsWith('.md'));
    assert.ok(mdUrls.length > 20, `/v/${v.id}/llms.txt should link archived .md pages`);
    for (const url of urls) {
      const pathname = new URL(url).pathname;
      const builtPath = join(dist, pathname.replace(/^\//, ''));
      assert.ok(existsSync(builtPath), `${pathname} (from /v/${v.id}/llms.txt) is not in dist/`);
      if (pathname.endsWith('.md')) {
        assert.ok(pathname.startsWith(`/v/${v.id}/`), `${pathname} must be scoped under /v/${v.id}/`);
        const route = pathname.slice(`/v/${v.id}`.length).replace(/\.md$/, '');
        const pagesRoot = join(ROOT, 'versions', v.id, 'pages');
        const source = [join(pagesRoot, `${route}.md`), join(pagesRoot, `${route}/index.md`)].find((file) => existsSync(file));
        assert.ok(source, `archived source for ${pathname} not found`);
        assert.equal(readFileSync(builtPath, 'utf8'), readFileSync(source, 'utf8'), pathname);
      }
    }
  }
});
