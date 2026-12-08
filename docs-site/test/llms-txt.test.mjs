// docs-site/llms.txt, in the llmstxt.org format: a title, a one-line summary,
// prose with release metadata, doc sections linking every sidebar page's .md
// source, and a Versions section linking llms-full.txt and per-version feeds.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DOC_GROUPS } from '../nav.mjs';
import { generateLlmsTxt } from '../llms-gen.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LLMS = readFileSync(join(ROOT, 'llms.txt'), 'utf8');
const VERSIONS = JSON.parse(readFileSync(join(ROOT, 'versions.json'), 'utf8'));
const LINK = /^- \[([^\]]+)\]\((https:\/\/vura\.io\/[^)\s]+)\)(?::\s+\S.*)?$/;

/** The Markdown source a vura.io `.md` URL serves, as build.mjs writes it. */
function sourceOf(url) {
  const route = new URL(url).pathname.replace(/\.md$/, '');
  return [join(ROOT, `pages${route}.md`), join(ROOT, `pages${route}/index.md`)].find((file) => existsSync(file));
}

describe('llms.txt', () => {
  const lines = LLMS.trimEnd().split('\n');
  const links = lines.filter((line) => line.startsWith('- ')).map((line) => line.match(LINK));
  const mdLinks = links.filter((m) => m && m[2].endsWith('.md'));
  const feedLinks = links.filter((m) => m && !m[2].endsWith('.md'));

  it('matches the generated latest llms.txt from versions.json and nav.mjs', () => {
    const latestEntry = VERSIONS.versions.find((v) => v.status === 'latest');
    const generated = generateLlmsTxt({
      version: latestEntry,
      versions: VERSIONS.versions,
      docGroups: DOC_GROUPS,
      pagesDir: join(ROOT, 'pages'),
    });
    expect(LLMS).toBe(generated);
  });

  it('has a title, a one-line summary, release metadata, and link sections', () => {
    expect(lines[0]).toBe('# Vura');
    expect(lines[1]).toBe('');
    expect(lines[2]).toMatch(/^> \S/);
    expect(LLMS).toContain(`v${VERSIONS.latestExact}`);
    expect(lines.filter((line) => line.startsWith('## ')).length).toBeGreaterThanOrEqual(3);
    expect(lines.filter((line) => line.startsWith('# '))).toHaveLength(1);
    const firstSection = lines.findIndex((line) => line.startsWith('## '));
    for (const line of lines.slice(firstSection)) {
      if (line === '' || line.startsWith('## ')) continue;
      expect(line, 'a section line that is not a "- [name](url): notes" link').toMatch(LINK);
    }
  });

  it('links only to docs pages that exist', () => {
    expect(mdLinks.length).toBeGreaterThan(20);
    for (const [line, , url] of mdLinks) {
      expect(url, line).toMatch(/\.md$/);
      expect(sourceOf(url), `${url} has no page in docs-site/pages`).toBeDefined();
    }
  });

  it('links every page in the docs sidebar exactly once', () => {
    const linked = mdLinks.map(([, , url]) => new URL(url).pathname.replace(/\.md$/, ''));
    const sidebar = DOC_GROUPS.flatMap((group) => group.items.map(([route]) => route));
    expect([...linked].sort()).toEqual([...sidebar].sort());
  });

  it('links llms-full.txt and every versioned llms.txt feed', () => {
    const feedPaths = feedLinks.map(([, , url]) => new URL(url).pathname);
    expect(feedPaths).toContain('/llms-full.txt');
    for (const v of VERSIONS.versions) {
      expect(feedPaths).toContain(`/v/${v.id}/llms.txt`);
    }
  });
});
