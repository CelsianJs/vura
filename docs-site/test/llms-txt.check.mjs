// The built site serves llms.txt and the Markdown page each of its links
// names. Run after a build: node --test docs-site/test/llms-txt.check.mjs
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const dist = `${ROOT}dist`;

test('dist/llms.txt is the source file', () => {
  assert.equal(readFileSync(`${dist}/llms.txt`, 'utf8'), readFileSync(`${ROOT}llms.txt`, 'utf8'));
});

test('every llms.txt link is a Markdown file in dist, with its page source', () => {
  const urls = [...readFileSync(`${ROOT}llms.txt`, 'utf8').matchAll(/\]\((https:\/\/vura\.io\/[^)\s]+)\)/g)].map((m) => m[1]);
  assert.ok(urls.length > 20);
  for (const url of urls) {
    const path = new URL(url).pathname;
    assert.ok(existsSync(`${dist}${path}`), `${path} is not in dist/`);
    const route = path.replace(/\.md$/, '');
    const source = [`${ROOT}pages${route}.md`, `${ROOT}pages${route}/index.md`].find((file) => existsSync(file));
    assert.equal(readFileSync(`${dist}${path}`, 'utf8'), readFileSync(source, 'utf8'), path);
  }
});
