// Docs search on Headband: records, sync, and the search box's logic.
// Run after a build: node --test docs-site/test/docs-search.check.mjs
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';
import { DOC_GROUPS } from '../nav.mjs';
import { DOCS_SEARCH_INDEX, DOCS_SEARCH_SETTINGS } from '../search/config.mjs';
import {
  buildDocsRecords,
  docsPagesFromNav,
  extractPageRecords,
  recordId,
  titleEntries,
} from '../search/records.mjs';
import { byteBatches, recordsProblem, syncDocsIndex, syncPlan } from '../search/sync.mjs';
import { CONFIG_MARKER, renderSearchScript, runDocsSearch, searchKey } from '../search/build-step.mjs';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const pages = docsPagesFromNav(DOC_GROUPS);
const builtHtml = (id) => readFileSync(join(dist, id.replace(/^\//, ''), 'index.html'), 'utf8');

const PAGE = { id: '/reference/demo', title: 'Demo', group: 'Reference' };
const shell = (inner) =>
  `<!DOCTYPE html><html><head><title>x</title><script>var a = "<main class=content>";</script></head><body>` +
  `<nav class="site-nav"><a href="/">Vura</a><button>Search docs</button></nav>` +
  `<div class="layout"><aside class="sidebar"><a>Sidebar link</a></aside>` +
  `<main class="content">${inner}</main></div><footer>MIT licensed</footer></body></html>`;

// --- records -----------------------------------------------------------------

test('a page gives a top record and one record per h2/h3 with an id', () => {
  const html = shell(
    '<h1 id="demo-page">Demo page</h1><p>Intro with <strong>re</strong>index &amp; &lt;tags&gt; &#39;quoted&#39;.</p>' +
      '<h2 id="first">First <code>thing</code></h2><p>First body.</p><pre><code>const x = 1;\n</code></pre>' +
      '<h4 id="minor">Minor heading</h4><p>Still first.</p>' +
      '<h3 id="nested">Nested</h3><p>Nested body.</p>' +
      '<svg><text>icon</text></svg><button>Copy</button>' +
      '<h2>No id</h2><p>Belongs to nested.</p>' +
      '<!-- a comment --><h2 id="second">Second</h2><ul><li>One</li><li>Two</li></ul>'
  );
  const records = extractPageRecords(html, PAGE, 10);
  assert.deepEqual(records.map((r) => r.id), [
    'reference_demo',
    'reference_demo__first',
    'reference_demo__nested',
    'reference_demo__second',
  ]);
  const [top, first, nested, second] = records;
  assert.equal(top.anchor, '');
  assert.equal(top.title, 'Demo');
  assert.equal(top.body, "Intro with reindex & <tags> 'quoted'.");
  assert.deepEqual(top.headings, ['Demo page', 'First thing', 'Second']);
  assert.equal(first.title, 'First thing');
  assert.equal(first.body, 'First body. Still first.');
  assert.equal(first.code, 'const x = 1;');
  assert.deepEqual(first.headings, ['Minor heading']);
  assert.equal(nested.section, 'First thing');
  assert.equal(nested.body, 'Nested body. Belongs to nested.');
  assert.deepEqual(nested.headings, ['No id']);
  assert.equal(second.body, 'One Two');
  assert.deepEqual(records.map((r) => r.order), [10, 11, 12, 13]);
  for (const r of records) {
    assert.doesNotMatch(`${r.body} ${r.code}`, /Sidebar|MIT licensed|Search docs|icon|Copy/);
    assert.equal(r.pageTitle, 'Demo');
    assert.equal(r.group, 'Reference');
  }
});

test('a page without the docs shell stops the records instead of indexing nothing', () => {
  assert.throws(() => extractPageRecords('<html><body><p>hi</p></body></html>', PAGE), /no <main class="content">/);
});

test('record ids are engine-safe and a repeated id keeps the first', () => {
  assert.equal(recordId('/self-host', ''), 'self-host');
  assert.equal(recordId('/ladder/0-create', 'step-1'), 'ladder_0-create__step-1');
  const html = shell('<p>x</p><h2 id="a">A</h2><p>y</p>');
  const records = buildDocsRecords([PAGE, { ...PAGE }], () => html);
  assert.equal(records.length, 2);
});

// --- the real build ------------------------------------------------------------

test('the built docs give whole records: every sidebar page, its anchors, and text', () => {
  const records = buildDocsRecords(pages, builtHtml);
  assert.equal(recordsProblem(records, pages), null);
  assert.ok(pages.length >= 30, 'build the complete site before checking search');
  assert.ok(records.length > pages.length * 4, `only ${records.length} records`);
  for (const r of records) {
    assert.match(r.id, /^[A-Za-z0-9_-]+$/);
    if (r.anchor) assert.ok(builtHtml(r.page).includes(` id="${r.anchor}"`), `${r.page}#${r.anchor} is not in the page`);
  }
  assert.ok(Buffer.byteLength(JSON.stringify(records)) < 2 * 1024 * 1024, 'records fit one write');
});

test('every heading has an id, unique on its page, and in-page links land on one', () => {
  assert.ok(builtHtml('/reference/errors').includes('<h2 id="factory-helpers">'));
  for (const page of pages) {
    const html = builtHtml(page.id);
    const ids = [...html.matchAll(/<h[1-6] id="([^"]+)"/g)].map((m) => m[1]);
    assert.equal([...html.matchAll(/<h[1-6][\s>]/g)].length, ids.length, `${page.id}: a heading has no id`);
    assert.equal(new Set(ids).size, ids.length, `${page.id}: duplicate heading ids`);
    for (const m of html.matchAll(/href="#([^"]+)"/g)) {
      assert.ok(ids.includes(m[1]), `${page.id}: #${m[1]} has no heading`);
    }
  }
});

test('every page loads /search.js, and the nav button stays hidden until it runs', () => {
  for (const page of pages) {
    const html = builtHtml(page.id);
    assert.equal([...html.matchAll(/<script src="\/search\.js" defer><\/script>/g)].length, 1, page.id);
    assert.match(html, /<button class="search-trigger"[^>]*\bhidden>/, page.id);
  }
  const landing = readFileSync(join(dist, 'index.html'), 'utf8');
  assert.match(landing, /<script src="\/search\.js" defer><\/script>/);
});

test('the built /search.js has its config inlined, and no key outside production', () => {
  const src = readFileSync(join(dist, 'search.js'), 'utf8');
  assert.ok(!src.includes(CONFIG_MARKER), 'the config marker is still there');
  const core = loadSearchScript(src);
  assert.equal(core.config.index, DOCS_SEARCH_INDEX);
  assert.equal(core.config.host, 'https://api.headband.dev');
  assert.ok(core.config.titles.length > pages.length * 4);
  if (process.env.VERCEL_ENV !== 'production') assert.equal(core.config.key, '');
  assert.doesNotMatch(src, /hb_adm_/, 'an admin key must never reach the browser');
});

// --- build step ------------------------------------------------------------------

test('only a search key is inlined; an admin key or junk gives none', () => {
  assert.equal(searchKey({ VURA_DOCS_SEARCH_KEY: ' hb_src_live_abc ' }), 'hb_src_live_abc');
  assert.equal(searchKey({ VURA_DOCS_SEARCH_KEY: 'hb_adm_live_abc' }), '');
  assert.equal(searchKey({}), '');
  const title = "A\u2028B costs $' and $& and $$ and $`";
  const src = renderSearchScript({ key: 'hb_src_x', host: 'h', index: 'i', titles: [{ p: '/a', a: '', t: title, s: 'G' }] });
  assert.doesNotMatch(src, /\u2028/);
  assert.equal(loadSearchScript(src).config.titles[0].t, title);
});

function siteFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'vura-docs-search-'));
  for (const page of pages) {
    const out = join(dir, page.id.replace(/^\//, ''));
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'index.html'), builtHtml(page.id));
  }
  return dir;
}

test('a sync that fails warns, never throws, and still writes the box', async () => {
  const dir = siteFixture();
  const warnings = [];
  const result = await runDocsSearch({
    staticDir: dir,
    groups: DOC_GROUPS,
    env: { VERCEL_ENV: 'production', VURA_DOCS_ADMIN_KEY: 'hb_adm_test', VURA_DOCS_SEARCH_KEY: 'hb_src_test' },
    fetch: async () => {
      throw new Error('connect ECONNREFUSED');
    },
    log: () => {},
    warn: (m) => warnings.push(m),
  });
  assert.equal(result.synced, false);
  assert.match(warnings.join('\n'), /not updated: POST \/v1\/indexes: connect ECONNREFUSED/);
  assert.equal(loadSearchScript(readFileSync(join(dir, 'search.js'), 'utf8')).config.key, 'hb_src_test');
});

test('records that do not look whole never reach the index', async () => {
  const dir = siteFixture();
  writeFileSync(join(dir, 'reference/config/index.html'), '<html><body>shell changed</body></html>');
  let calls = 0;
  const warnings = [];
  const result = await runDocsSearch({
    staticDir: dir,
    groups: DOC_GROUPS,
    env: { VERCEL_ENV: 'production', VURA_DOCS_ADMIN_KEY: 'hb_adm_test' },
    fetch: async () => {
      calls++;
      return new Response('{}');
    },
    log: () => {},
    warn: (m) => warnings.push(m),
  });
  assert.equal(calls, 0);
  assert.equal(result.synced, false);
  assert.match(warnings.join('\n'), /do not look whole/);
  // The box still gets the sidebar's titles.
  const titles = loadSearchScript(readFileSync(join(dir, 'search.js'), 'utf8')).config.titles;
  assert.equal(titles.length, pages.length);
});

// --- sync -------------------------------------------------------------------------

test('only a production build with an admin key syncs', () => {
  assert.equal(syncPlan({}).run, false);
  assert.equal(syncPlan({ VERCEL_ENV: 'preview', VURA_DOCS_ADMIN_KEY: 'hb_adm_x' }).run, false);
  assert.match(syncPlan({ VERCEL_ENV: 'production' }).reason, /not set/);
  assert.match(syncPlan({ VERCEL_ENV: 'production', VURA_DOCS_ADMIN_KEY: 'hb_src_x' }).reason, /not an admin key/);
  const plan = syncPlan({ VERCEL_ENV: 'production', VURA_DOCS_ADMIN_KEY: ' hb_adm_x ' });
  assert.deepEqual(plan, { run: true, adminKey: 'hb_adm_x', host: 'https://api.headband.dev' });
  assert.equal(syncPlan({ DOCS_SEARCH_SYNC: '1', VURA_DOCS_ADMIN_KEY: 'hb_adm_x' }).run, true);
});

test('records that miss a page, prose or anchors are refused', () => {
  const two = [
    { id: '/a', title: 'A', group: 'G' },
    { id: '/b', title: 'B', group: 'G' },
  ];
  const rec = (page, anchor, body = 'text') => ({ id: recordId(page, anchor), page, anchor, body, code: '' });
  const whole = [rec('/a', ''), rec('/a', 'x'), rec('/b', ''), rec('/b', 'y')];
  assert.equal(recordsProblem(whole, two), null);
  assert.match(recordsProblem([rec('/a', ''), rec('/a', 'x')], two), /no record for 1 pages: \/b/);
  assert.match(recordsProblem([rec('/a', '', ''), rec('/b', '', '')], two), /body text/);
  assert.match(recordsProblem([rec('/a', ''), rec('/b', '')], two), /headings lost their ids/);
  assert.match(recordsProblem([rec('/a', ''), rec('/a', 'x', ''), rec('/b', ''), rec('/b', 'y', '')], two), /anchors have any text/);
  assert.match(recordsProblem([], []), /no pages/);
});

test('byte batches keep order and never split a record', () => {
  const recs = Array.from({ length: 10 }, (_, i) => ({ i, pad: 'x'.repeat(40) }));
  const batches = byteBatches(recs, 120);
  assert.deepEqual(batches.flat(), recs);
  assert.ok(batches.length > 1);
});

function fakeHeadband({ existing = [], taskStatuses = ['enqueued', 'succeeded'], fail = {} } = {}) {
  const calls = [];
  const statuses = [...taskStatuses];
  const reply = (status, json) => new Response(JSON.stringify(json), { status });
  const fetch = async (url, init) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const call = { method: init.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body, auth: init.headers.Authorization };
    calls.push(call);
    const key = `${init.method} ${u.pathname}`;
    if (fail[key]) return reply(fail[key], { code: 'boom', error: 'failed' });
    if (key === 'POST /v1/indexes') return reply(409, { code: 'index_already_exists' });
    if (key === `PATCH /v1/indexes/${DOCS_SEARCH_INDEX}/settings`) return reply(202, { taskUid: 1 });
    if (key === 'GET /v1/documents') {
      const offset = Number(call.query.offset);
      return reply(200, { results: existing.slice(offset, offset + Number(call.query.limit)) });
    }
    if (key === 'POST /v1/documents') return reply(202, { taskUid: 7 });
    if (key === 'GET /v1/tasks/7') return reply(200, { status: statuses.shift() ?? 'succeeded' });
    if (key === 'DELETE /v1/documents') return reply(202, { taskUid: 8 });
    return reply(404, { code: 'not_found' });
  };
  return { calls, fetch };
}

const syncOpts = (records, version = 100) => ({
  host: 'https://hb.test/',
  adminKey: 'hb_adm_test',
  index: DOCS_SEARCH_INDEX,
  records,
  version,
});
const recs = [{ id: 'a' }, { id: 'b' }];

test('a sync creates the index, applies settings, writes, waits, then deletes stale ids', async () => {
  const hb = fakeHeadband({ existing: [{ id: 'a', version: 90 }, { id: 'gone', version: 90 }, { id: 'newer', version: 100 }] });
  const result = await syncDocsIndex(syncOpts(recs), { fetch: hb.fetch, sleep: async () => {} });
  assert.deepEqual(result, { written: 2, deleted: 2 });
  assert.deepEqual(hb.calls.map((c) => `${c.method} ${c.path}`), [
    'POST /v1/indexes',
    `PATCH /v1/indexes/${DOCS_SEARCH_INDEX}/settings`,
    'GET /v1/documents',
    'POST /v1/documents',
    'GET /v1/tasks/7',
    'GET /v1/tasks/7',
    'DELETE /v1/documents',
  ]);
  assert.ok(hb.calls.every((c) => c.auth === 'Bearer hb_adm_test'));
  assert.deepEqual(hb.calls[1].body, DOCS_SEARCH_SETTINGS);
  assert.deepEqual(hb.calls[3].body, [{ id: 'a', version: 100 }, { id: 'b', version: 100 }]);
  assert.deepEqual(hb.calls[6].body, { ids: ['gone', 'newer'] });
});

test('an older build writes nothing over a newer one', async () => {
  const hb = fakeHeadband({ existing: [{ id: 'a', version: 200 }] });
  const result = await syncDocsIndex(syncOpts(recs, 100), { fetch: hb.fetch, sleep: async () => {} });
  assert.equal(result.written, 0);
  assert.match(result.skipped, /newer build \(version 200\)/);
  assert.ok(!hb.calls.some((c) => c.method === 'POST' && c.path === '/v1/documents'));
  assert.ok(!hb.calls.some((c) => c.method === 'DELETE'));
});

test('a stopped sync sends nothing more', async () => {
  const hb = fakeHeadband({ existing: [{ id: 'gone', version: 1 }] });
  const stop = new AbortController();
  const fetch = async (url, init) => {
    const res = await hb.fetch(url, init);
    if (init.method === 'PATCH') stop.abort();
    return res;
  };
  await assert.rejects(syncDocsIndex({ ...syncOpts(recs), signal: stop.signal }, { fetch }), /the sync was stopped/);
  assert.deepEqual(hb.calls.map((c) => c.method), ['POST', 'PATCH']);
});

test('a failed write or task stops the sync before any delete', async () => {
  const failedWrite = fakeHeadband({ existing: [{ id: 'gone', version: 1 }], fail: { 'POST /v1/documents': 413 } });
  await assert.rejects(syncDocsIndex(syncOpts(recs), { fetch: failedWrite.fetch }), /write documents: 413 boom failed/);
  assert.ok(!failedWrite.calls.some((c) => c.method === 'DELETE'));

  const failedTask = fakeHeadband({ existing: [{ id: 'gone', version: 1 }], taskStatuses: ['failed'] });
  await assert.rejects(syncDocsIndex(syncOpts(recs), { fetch: failedTask.fetch, sleep: async () => {} }), /task 7 failed/);
  assert.ok(!failedTask.calls.some((c) => c.method === 'DELETE'));

  const badKey = fakeHeadband({ fail: { 'POST /v1/indexes': 401 } });
  await assert.rejects(syncDocsIndex(syncOpts(recs), { fetch: badKey.fetch }), /create index: 401/);
});

// --- the search box's logic (search.js, without a DOM) ---------------------------

/** Runs search.js the way Node tests can: no document, so it exposes its core. */
function loadSearchScript(src, globals = {}) {
  const sandbox = { setTimeout, clearTimeout, AbortController, Promise, ...globals };
  vm.runInNewContext(src, sandbox);
  return sandbox.__vuraDocsSearch;
}

const TITLES = [
  { p: '/reference/config', a: '', t: 'vura.config', s: 'Reference' },
  { p: '/reference/config', a: 'server', t: 'server', s: 'vura.config' },
  { p: '/reference/errors', a: 'factory-helpers', t: 'Factory helpers', s: 'Error handling' },
];
const BOX = { key: 'hb_src_test', host: 'https://hb.test', index: DOCS_SEARCH_INDEX, titles: TITLES };
const sourceJs = readFileSync(fileURLToPath(new URL('../search.js', import.meta.url)), 'utf8');

/** A core over a fake fetch; timers run 100 times faster so timeouts take milliseconds. */
function boxCore(fetchImpl, config = BOX) {
  const fast = (fn, ms) => setTimeout(fn, (ms ?? 0) / 100);
  const { createCore } = loadSearchScript(sourceJs, { setTimeout: fast });
  let t = 0;
  const core = createCore(config, { fetch: fetchImpl, now: () => (t += 5000), sleep: async () => {}, random: () => 0 });
  // Plain values: arrays made inside the vm are another realm's, which deepEqual tells apart.
  const plain = (v) => JSON.parse(JSON.stringify(v));
  return {
    search: async (q) => plain(await core.search(q)),
    shown: (state) => plain(core.shown(state)),
    warm: () => core.warm(),
  };
}

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

test('with no search key the box is the title filter, and sends nothing', async () => {
  let calls = 0;
  const core = boxCore(async () => {
    calls++;
    return json(200, { hits: [] });
  }, { ...BOX, key: '' });
  const answer = await core.search('factory');
  assert.equal(answer.source, 'titles');
  assert.equal(answer.reason, 'no-client');
  assert.deepEqual(answer.results.map((r) => r.href), ['/reference/errors#factory-helpers']);
  core.warm();
  assert.equal(calls, 0);
});

test('Headband hits become links the build knows, with highlights parsed, never as HTML', async () => {
  let sent;
  const core = boxCore(async (url, init) => {
    sent = { url, init, body: JSON.parse(init.body) };
    return json(200, {
      hits: [
        { page: '/reference/errors', anchor: 'factory-helpers', title: 'x', _formatted: { title: '\uE000Factory\uE001 helpers', body: 'use \uE000badRequest\uE001 <img src=x onerror=alert(1)>' } },
        { page: '/evil', anchor: '', title: 'Not ours' },
        { page: '/reference/config', anchor: 'nope"><script>', title: 'Bad anchor' },
        { page: '/reference/errors', anchor: 'factory-helpers', title: 'Duplicate' },
        { page: '/reference/config', anchor: '', title: 'vura.config', _formatted: { body: 'no match here' } },
      ],
    });
  });
  const answer = await core.search(' facotry ');
  assert.equal(sent.url, 'https://hb.test/v1/search');
  assert.equal(sent.init.method, 'POST');
  assert.equal(sent.init.headers.Authorization, 'Bearer hb_src_test');
  assert.equal(sent.body.index, DOCS_SEARCH_INDEX);
  assert.equal(sent.body.q, 'facotry');
  assert.equal(answer.source, 'headband');
  assert.deepEqual(answer.results.map((r) => r.href), ['/reference/errors#factory-helpers', '/reference/config']);
  const [first, second] = answer.results;
  assert.deepEqual(first.titleParts, [{ text: 'Factory', hit: true }, { text: ' helpers', hit: false }]);
  assert.deepEqual(first.snippet.map((p) => p.text), ['use ', 'badRequest', ' <img src=x onerror=alert(1)>']);
  assert.equal(second.snippet, undefined);
});

test('zero hits, an error status or a body it cannot read falls back to the title filter', async () => {
  const noHits = await boxCore(async () => json(200, { hits: [{ page: '/evil', anchor: '' }] })).search('server');
  assert.equal(noHits.reason, 'no-hits');
  assert.deepEqual(noHits.results.map((r) => r.title), ['server']);

  const unauthorized = await boxCore(async () => json(401, { code: 'invalid_api_key' })).search('server');
  assert.equal(unauthorized.reason, 'failed');
  assert.deepEqual(unauthorized.results.map((r) => r.title), ['server']);

  const junk = await boxCore(async () => new Response('<html>oops</html>', { status: 200 })).search('server');
  assert.equal(junk.reason, 'failed');
});

test('a network error or a 503 is retried once, marked; a 401 is not', async () => {
  const seen = [];
  const flaky = boxCore(async (url, init) => {
    seen.push(init.headers['x-hb-retry'] ?? '');
    if (seen.length === 1) throw new TypeError('Failed to fetch');
    return json(200, { hits: [{ page: '/reference/config', anchor: 'server', title: 'server' }] });
  });
  const answer = await flaky.search('server');
  assert.equal(answer.source, 'headband');
  assert.deepEqual(seen, ['', '1']);

  let busy = 0;
  const down = await boxCore(async () => {
    busy++;
    return json(503, {});
  }).search('server');
  assert.equal(down.reason, 'failed');
  assert.equal(busy, 2);

  let denied = 0;
  await boxCore(async () => {
    denied++;
    return json(401, {});
  }).search('server');
  assert.equal(denied, 1);

  let draining = 0;
  await boxCore(async () => {
    draining++;
    return json(503, {}, { 'retry-after': '30' });
  }).search('server');
  assert.equal(draining, 1, 'a long Retry-After is answered as is');
});

test('a search that never answers times out, retries once, then shows titles', async () => {
  let attempts = 0;
  const answer = await boxCore((url, init) => {
    attempts++;
    return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  }).search('server');
  assert.equal(answer.reason, 'failed');
  assert.equal(attempts, 2);
  assert.deepEqual(answer.results.map((r) => r.title), ['server']);

  // A fetch that ignores the abort still loses to the timeout.
  const stuck = await boxCore(() => new Promise(() => {})).search('server');
  assert.equal(stuck.reason, 'failed');
});

// shown() may keep the hits of a query the typed one extends, for 0.7 s, so the
// list does not flicker. Enter never opens those: search.js sends the typed
// query and opens its own answer (checked in a browser, see the PR).
test('the list shows an older answer only for a query the typed one extends, and only until slow', () => {
  const core = boxCore(async () => json(200, { hits: [] }));
  const hb = { query: 'conf', source: 'headband', results: [{ key: '/reference/config#', title: 'vura.config' }] };
  // The answer for this query.
  assert.equal(core.shown({ query: 'conf', answer: hb, slowQuery: null }).fromHeadband, true);
  // Typed on from it, while the next search is on its way: kept, until that search is slow.
  assert.equal(core.shown({ query: 'confi', answer: hb, slowQuery: null }).forQuery, 'conf');
  const slow = core.shown({ query: 'confi', answer: hb, slowQuery: 'confi' });
  assert.equal(slow.fromHeadband, false);
  assert.equal(slow.forQuery, 'confi');
  // A different query: the title filter for what is typed, never the old answer.
  const other = core.shown({ query: 'factory', answer: hb, slowQuery: null });
  assert.equal(other.fromHeadband, false);
  assert.deepEqual(other.results.map((r) => r.title), ['Factory helpers']);
  // A failed search for this query says so.
  const failed = core.shown({ query: 'x', answer: { query: 'x', source: 'titles', reason: 'failed', results: [] }, slowQuery: null });
  assert.equal(failed.degraded, true);
});

test('opening the box warms the index once per window, then primes the preflight', async () => {
  const calls = [];
  const { createCore } = loadSearchScript(sourceJs);
  let t = 0;
  const core = createCore(BOX, {
    fetch: async (url, init) => {
      calls.push(`${init.method} ${url} ${init.body ?? ''}`);
      return json(200, {});
    },
    now: () => t,
  });
  core.warm();
  core.warm();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls, [
    `POST https://hb.test/v1/warm ${JSON.stringify({ indexes: [DOCS_SEARCH_INDEX], level: 'focus' })}`,
    'OPTIONS https://hb.test/v1/search ',
  ]);
  t = 20_000;
  core.warm();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.length, 4);
});

test('title entries carry where each record links and what it sits under', () => {
  const entries = titleEntries([
    { page: '/a', anchor: '', title: 'A', pageTitle: 'A', group: 'G' },
    { page: '/a', anchor: 'x', title: 'X', pageTitle: 'A', group: 'G' },
    { page: '/a', anchor: 'y', title: 'Y', pageTitle: 'A', group: 'G', section: 'X' },
  ]);
  assert.deepEqual(entries.map((e) => e.s), ['G', 'A', 'A › X']);
  assert.ok(existsSync(join(dist, 'search.js')));
});
