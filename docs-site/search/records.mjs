// Build-time only: turns the docs pages build.mjs wrote into the records the
// docs search index holds. One record per page top and one per h2/h3 anchor.
//
// The source is the built HTML, so the index holds exactly what a reader sees.
// The sidebar (../nav.mjs) still says which pages exist: every one of them must
// have a record, or the sync refuses to run (sync.mjs, recordsProblem).
//
// The HTML is our own: marked's output inside build.mjs's page shell. That is
// why a small tokenizer is enough here, with no HTML parser dependency. Text a
// reader sees is never a raw "<" in that output (marked escapes it), so every
// "<" starts a tag or a comment.

/** Longest prose and code kept per record. A docs section is far shorter. */
export const MAX_BODY_CHARS = 12_000;
export const MAX_CODE_CHARS = 4_000;

/** Elements whose text a reader does not read as docs: chrome, icons, controls. */
const SKIP_TAGS = new Set(['script', 'style', 'svg', 'button', 'nav', 'noscript', 'template']);
/** Inline elements: no word break at their edges, so "re<b>index</b>" stays one word. */
const INLINE_TAGS = new Set([
  'a', 'abbr', 'b', 'code', 'em', 'i', 'kbd', 'mark', 's', 'small', 'span', 'strong', 'sub', 'sup', 'u',
]);
/** Elements with no closing tag. */
const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'wbr', 'source', 'col', 'area', 'base', 'embed', 'track']);
/** Headings that start a record of their own. Deeper ones are headings of the record they sit in. */
const ANCHOR_HEADINGS = new Set(['h2', 'h3']);
const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
/** Elements whose content is raw text, never tags. */
const RAW_TEXT_TAGS = new Set(['script', 'style']);

/** The pages the index must hold, from the sidebar, in reading order. */
export function docsPagesFromNav(groups) {
  return groups.flatMap((group) =>
    group.items.map(([route, label]) => ({ id: route, title: label, group: group.label }))
  );
}

/** A record id the engine takes: letters, digits, `-` and `_` only. */
export function recordId(page, anchor) {
  const base = page.replace(/^\/+/, '').replace(/\/+$/, '') || 'index';
  const raw = anchor ? `${base}__${anchor}` : base;
  return raw.replace(/[^A-Za-z0-9_-]/g, '_');
}

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try {
        return String.fromCodePoint(n);
      } catch {
        return m;
      }
    }
    return NAMED_ENTITIES[e] ?? m;
  });
}

function attrsOf(raw) {
  const attrs = {};
  for (const m of raw.matchAll(/([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

/** The HTML as a list of open, close and text tokens. Comments and doctypes are dropped. */
export function tokenize(html) {
  const tokens = [];
  const re = /<!--[\s\S]*?-->|<![^>]*>|<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>|<([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|([^<]+)|</g;
  for (let m; (m = re.exec(html)) !== null; ) {
    if (m[1]) tokens.push({ type: 'close', name: m[1].toLowerCase() });
    else if (m[2]) {
      const name = m[2].toLowerCase();
      const raw = m[3] ?? '';
      tokens.push({ type: 'open', name, attrs: attrsOf(raw), selfClosing: /\/\s*$/.test(raw) || VOID_TAGS.has(name) });
      // Script and style hold raw text up to their own closing tag: a "<" in there is not a tag.
      if (RAW_TEXT_TAGS.has(name)) {
        const end = html.toLowerCase().indexOf(`</${name}`, re.lastIndex);
        const stop = end === -1 ? html.length : end;
        tokens.push({ type: 'text', text: html.slice(re.lastIndex, stop) });
        re.lastIndex = stop;
      }
    } else if (m[4] !== undefined) tokens.push({ type: 'text', text: decodeEntities(m[4]) });
    else if (m[0] === '<') tokens.push({ type: 'text', text: '<' });
  }
  return tokens;
}

function collapse(s) {
  return s.replace(/\s+/g, ' ').trim();
}

function clip(s, max) {
  if (s.length <= max) return s;
  const cut = s.lastIndexOf(' ', max);
  return s.slice(0, cut > max * 0.8 ? cut : max);
}

/**
 * The records of one built page: its top, then one per h2/h3 with an id. Text
 * belongs to the nearest anchor heading above it, else to the page top. Throws
 * when the page has no `<main class="content">`, so a change to the page shell
 * stops the sync instead of filling the index with empty pages.
 */
export function extractPageRecords(html, page, firstOrder = 0) {
  const tokens = tokenize(html);
  const sections = [{ anchor: '', title: page.title, parent: '', headings: [], body: [], code: [] }];
  let current = sections[0];
  let h2Title = '';
  let pageHeading = '';

  let inMain = false;
  let mainDepth = 0;
  let foundMain = false;
  let depth = 0;
  let skipDepth = 0;
  let preDepth = 0;
  /** The heading being read: its tag, id and text so far. */
  let heading = null;

  const push = (text) => {
    if (heading) heading.text.push(text);
    else current[preDepth > 0 ? 'code' : 'body'].push(text);
  };

  for (const t of tokens) {
    if (!inMain) {
      if (t.type === 'open' && !t.selfClosing) {
        depth++;
        if (!foundMain && t.name === 'main' && (t.attrs.class ?? '').split(/\s+/).includes('content')) {
          inMain = true;
          foundMain = true;
          mainDepth = depth;
        }
      } else if (t.type === 'close') depth--;
      continue;
    }

    if (t.type === 'open') {
      if (t.selfClosing) {
        if (skipDepth === 0 && !INLINE_TAGS.has(t.name)) push(' ');
        continue;
      }
      depth++;
      if (skipDepth > 0 || SKIP_TAGS.has(t.name) || t.attrs['aria-hidden'] === 'true') {
        skipDepth++;
        continue;
      }
      if (t.name === 'pre') preDepth++;
      if (HEADING_TAGS.has(t.name) && !heading) {
        heading = { name: t.name, id: t.attrs.id ?? '', text: [] };
      } else if (!INLINE_TAGS.has(t.name)) push(' ');
    } else if (t.type === 'close') {
      depth--;
      if (depth < mainDepth) {
        inMain = false;
        break;
      }
      if (skipDepth > 0) {
        skipDepth--;
        continue;
      }
      if (t.name === 'pre') preDepth = Math.max(0, preDepth - 1);
      if (heading && t.name === heading.name) {
        const text = collapse(heading.text.join(''));
        const { name, id } = heading;
        heading = null;
        if (!text) continue;
        if (name === 'h1') {
          if (!pageHeading) pageHeading = text;
        } else if (ANCHOR_HEADINGS.has(name) && /^[\p{L}\p{N}_-]+$/u.test(id)) {
          if (name === 'h2') {
            h2Title = text;
            sections[0].headings.push(text);
          }
          current = {
            anchor: id,
            title: text,
            parent: name === 'h3' ? h2Title : '',
            headings: [],
            body: [],
            code: [],
          };
          sections.push(current);
        } else {
          current.headings.push(text);
        }
      } else if (!INLINE_TAGS.has(t.name)) push(' ');
    } else if (skipDepth === 0) {
      push(t.text);
    }
  }

  if (!foundMain) {
    throw new Error(`docs search: no <main class="content"> in the built page "${page.id}"`);
  }

  // The page's own heading is searchable on its top: "Rung 3 — API route: a backend endpoint".
  if (pageHeading && pageHeading !== page.title) sections[0].headings.unshift(pageHeading);

  return sections.map((s, i) => ({
    id: recordId(page.id, s.anchor),
    page: page.id,
    anchor: s.anchor,
    title: s.title,
    pageTitle: page.title,
    group: page.group,
    ...(s.parent ? { section: s.parent } : {}),
    headings: [...new Set(s.headings)].filter((h) => h !== s.title),
    body: clip(collapse(s.body.join('')), MAX_BODY_CHARS),
    code: clip(collapse(s.code.join('')), MAX_CODE_CHARS),
    order: firstOrder + i,
  }));
}

/** The pages' records in reading order, given each page's built HTML. */
export function buildDocsRecords(pages, htmlFor) {
  const records = [];
  const ids = new Set();
  for (const page of pages) {
    for (const r of extractPageRecords(htmlFor(page.id), page, records.length)) {
      // Two anchors that sanitize to one id: the first, in reading order, keeps it.
      if (ids.has(r.id)) continue;
      ids.add(r.id);
      records.push(r);
    }
  }
  return records;
}

/**
 * What the search box's title filter matches: every record's title, the page it
 * is on, and where it links. Small enough to inline into /search.js.
 */
export function titleEntries(records) {
  return records.map((r) => ({
    p: r.page,
    a: r.anchor,
    t: r.title,
    s: r.anchor ? (r.section ? `${r.pageTitle} › ${r.section}` : r.pageTitle) : r.group,
  }));
}
