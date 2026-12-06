// docs-site/llms.txt, in the llmstxt.org format: a title, a one-line summary,
// prose, then sections of links. Every link must land on a docs page, and
// every page in the sidebar must be linked, so a page added to the docs
// cannot be left out of what agents read.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DOC_GROUPS } from '../nav.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LLMS = readFileSync(`${ROOT}llms.txt`, 'utf8');
const LINK = /^- \[([^\]]+)\]\((https:\/\/vura\.io\/[^)\s]+)\)(?::\s+\S.*)?$/;

/** The Markdown source a vura.io `.md` URL serves, as build.mjs writes it. */
function sourceOf(url) {
  const route = new URL(url).pathname.replace(/\.md$/, '');
  return [`${ROOT}pages${route}.md`, `${ROOT}pages${route}/index.md`].find((file) => existsSync(file));
}

describe('llms.txt', () => {
  const lines = LLMS.split('\n');
  const links = lines.filter((line) => line.startsWith('- ')).map((line) => line.match(LINK));

  it('has a title, a one-line summary and link sections', () => {
    expect(lines[0]).toBe('# Vura');
    expect(lines[1]).toBe('');
    expect(lines[2]).toMatch(/^> \S/);
    expect(lines.filter((line) => line.startsWith('## ')).length).toBeGreaterThanOrEqual(2);
    expect(lines.filter((line) => line.startsWith('# '))).toHaveLength(1);
    // Inside the sections, every line is a link or blank.
    const firstSection = lines.findIndex((line) => line.startsWith('## '));
    for (const line of lines.slice(firstSection)) {
      if (line === '' || line.startsWith('## ')) continue;
      expect(line, 'a section line that is not a "- [name](url): notes" link').toMatch(LINK);
    }
  });

  it('links only to docs pages that exist', () => {
    expect(links.length).toBeGreaterThan(20);
    for (const [line, , url] of links) {
      expect(url, line).toMatch(/\.md$/);
      expect(sourceOf(url), `${url} has no page in docs-site/pages`).toBeDefined();
    }
  });

  it('links every page in the docs sidebar exactly once', () => {
    const linked = links.map(([, , url]) => new URL(url).pathname.replace(/\.md$/, ''));
    const sidebar = DOC_GROUPS.flatMap((group) => group.items.map(([route]) => route));
    expect([...linked].sort()).toEqual([...sidebar].sort());
  });
});
