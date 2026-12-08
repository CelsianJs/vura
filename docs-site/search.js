// vura.io docs search. The nav's "Search docs" button, `/` and Cmd/Ctrl+K open
// it; Esc closes, arrows and Enter move and open.
//
// On latest production builds with a Headband key, it searches the Headband
// index (`vura-docs`, see search/config.mjs), typo tolerant. On archived
// versions (e.g. /v/0.9/search.js) and builds without a Headband key, it
// searches that version's scoped search-index.json (e.g. /v/0.9/search-index.json)
// so latest never leaks archived results and archived pages only return matches
// within their own version. When neither index answers, it falls back to the
// inlined title filter. It never shows or opens an answer for a query other
// than the one typed.
//
// The build (search/build-step.mjs) writes this file to /search.js (and
// /v/<id>/search.js) with its version-scoped config inlined at the marker
// below. Plain script, no dependencies.
(function (root) {
  'use strict';

  var CONFIG = /*@vura-docs-search-config*/null;

  /** One attempt's limit. Headband retries a search on its other box within about 3.1 s. */
  var TIMEOUT_MS = 3500;
  /** A pause in typing before a search is sent. */
  var DEBOUNCE_MS = 90;
  /** After this, a search on its way shows the title filter for what is typed. */
  var SLOW_MS = 700;
  /** At most one focus warm per this window. */
  var WARM_WINDOW_MS = 10000;
  /** At most one retry per this window, so a failing Headband is not asked twice per keystroke. */
  var RETRY_WINDOW_MS = 1000;
  var LIMIT = 12;
  var TITLE_LIMIT = 20;
  /** Markers around a matched word. Private-use characters, so no docs text holds them. */
  var HL_PRE = '\uE000';
  var HL_POST = '\uE001';
  var ANCHOR_RE = /^[\p{L}\p{N}_-]*$/u;

  // --- core: no DOM, so tests run it in Node -------------------------------

  function createCore(config, deps) {
    config = config || {};
    deps = deps || {};
    var fetchFn = deps.fetch || (typeof fetch === 'function' ? fetch.bind(root) : null);
    var now = deps.now || function () { return Date.now(); };
    var sleep = deps.sleep || function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
    var random = deps.random || Math.random;
    var titles = Array.isArray(config.titles) ? config.titles : [];
    var host = String(config.host || '').replace(/\/+$/, '');
    var key = typeof config.key === 'string' && /^hb_src_\S+$/.test(config.key) ? config.key : '';
    var indexUrl = typeof config.indexUrl === 'string' && config.indexUrl ? config.indexUrl : '';
    var hasClient = !!(key && host && fetchFn && config.index);
    var hasLocalIndex = !hasClient && !!(indexUrl && fetchFn);
    var lastRetry = -Infinity;
    var lastWarm = -Infinity;
    var localIndexPromise = null;

    // The links the box may open: only pages and anchors this version's build knows.
    var known = {};
    for (var i = 0; i < titles.length; i++) known[titles[i].p + '#' + titles[i].a] = titles[i];

    function hrefFor(page, anchor) {
      // Like the sidebar's links. Vercel adds the slash and keeps the fragment.
      return (page.replace(/\/+$/, '') || '/') + (anchor ? '#' + encodeURIComponent(anchor) : '');
    }

    function titleResults(query) {
      var q = query.trim().toLowerCase();
      var out = [];
      for (var i = 0; i < titles.length && out.length < TITLE_LIMIT; i++) {
        var e = titles[i];
        if (!q || e.t.toLowerCase().indexOf(q) !== -1 || e.s.toLowerCase().indexOf(q) !== -1) {
          out.push({
            key: e.p + '#' + e.a,
            href: hrefFor(e.p, e.a),
            title: e.t,
            subtitle: e.s,
            titleParts: markQuery(e.t, q),
          });
        }
      }
      return out;
    }

    /** The title with the typed text marked, for title-filter and local-index results. */
    function markQuery(text, q) {
      if (!q) return [{ text: text, hit: false }];
      var at = text.toLowerCase().indexOf(q);
      if (at === -1) return [{ text: text, hit: false }];
      var parts = [];
      if (at > 0) parts.push({ text: text.slice(0, at), hit: false });
      parts.push({ text: text.slice(at, at + q.length), hit: true });
      if (at + q.length < text.length) parts.push({ text: text.slice(at + q.length), hit: false });
      return parts;
    }

    function makeSnippet(text, terms) {
      if (!text) return undefined;
      var lower = text.toLowerCase();
      var hitAt = -1;
      var hitLen = 0;
      for (var i = 0; i < terms.length; i++) {
        var idx = lower.indexOf(terms[i]);
        if (idx !== -1 && (hitAt === -1 || idx < hitAt)) {
          hitAt = idx;
          hitLen = terms[i].length;
        }
      }
      if (hitAt === -1) return undefined;
      var start = Math.max(0, hitAt - 48);
      var end = Math.min(text.length, hitAt + hitLen + 96);
      var slice = (start > 0 ? '...' : '') + text.slice(start, end) + (end < text.length ? '...' : '');
      var offset = hitAt - start + (start > 0 ? 3 : 0);
      var parts = [];
      if (offset > 0) parts.push({ text: slice.slice(0, offset), hit: false });
      parts.push({ text: slice.slice(offset, offset + hitLen), hit: true });
      if (offset + hitLen < slice.length) parts.push({ text: slice.slice(offset + hitLen), hit: false });
      return parts;
    }

    function loadLocalIndex() {
      if (!localIndexPromise) {
        localIndexPromise = Promise.resolve()
          .then(function () { return fetchFn(indexUrl); })
          .then(function (res) {
            if (!res || !res.ok) throw new Error('index unavailable');
            return res.json();
          })
          .then(function (data) {
            return data && Array.isArray(data.records) ? data.records : [];
          })
          .catch(function () {
            localIndexPromise = null;
            return null;
          });
      }
      return localIndexPromise;
    }

    function localIndexResults(records, query) {
      var q = query.trim().toLowerCase();
      var terms = q.split(/\s+/).filter(Boolean);
      if (!terms.length) return [];
      var scored = [];
      for (var i = 0; i < records.length; i++) {
        var r = records[i];
        var page = str(r.page);
        var anchor = str(r.anchor);
        var k = page + '#' + anchor;
        var entry = known[k];
        if (!entry || !ANCHOR_RE.test(anchor)) continue;
        var titleL = str(r.title).toLowerCase();
        var pageTitleL = str(r.pageTitle).toLowerCase();
        var headingsL = Array.isArray(r.headings) ? r.headings.join(' ').toLowerCase() : '';
        var bodyL = str(r.body).toLowerCase();
        var codeL = str(r.code).toLowerCase();
        var score = 0;
        var matchedAll = true;
        for (var j = 0; j < terms.length; j++) {
          var term = terms[j];
          var ts = 0;
          if (titleL.indexOf(term) !== -1) ts += 10;
          if (headingsL.indexOf(term) !== -1) ts += 6;
          if (pageTitleL.indexOf(term) !== -1) ts += 5;
          if (bodyL.indexOf(term) !== -1) ts += 3;
          if (codeL.indexOf(term) !== -1) ts += 2;
          if (ts === 0) { matchedAll = false; break; }
          score += ts;
        }
        if (!matchedAll) continue;
        if (titleL.indexOf(q) !== -1) score += 8;
        scored.push({ score: score, order: typeof r.order === 'number' ? r.order : i, record: r, entry: entry, key: k });
      }
      scored.sort(function (a, b) {
        return b.score - a.score || a.order - b.order;
      });
      var out = [];
      for (var n = 0; n < scored.length && out.length < LIMIT; n++) {
        var item = scored[n];
        var snippet = makeSnippet(str(item.record.body) || str(item.record.code), terms);
        out.push({
          key: item.key,
          href: hrefFor(item.entry.p, item.entry.a),
          title: item.entry.t,
          subtitle: item.entry.s,
          titleParts: markQuery(item.entry.t, q),
          snippet: snippet,
        });
      }
      return out;
    }

    function parseHighlighted(text) {
      var parts = [];
      var hit = false;
      var buf = '';
      function flush() {
        if (buf) parts.push({ text: buf, hit: hit });
        buf = '';
      }
      for (var i = 0; i < text.length; i++) {
        var ch = text.charAt(i);
        if (ch === HL_PRE) { flush(); hit = true; }
        else if (ch === HL_POST) { flush(); hit = false; }
        else buf += ch;
      }
      flush();
      return parts;
    }

    function str(v) {
      return typeof v === 'string' ? v : '';
    }

    /** Headband's hits as results. A hit is used only when the build knows its page and anchor. */
    function headbandResults(hits) {
      var out = [];
      var seen = {};
      for (var i = 0; i < hits.length; i++) {
        var hit = hits[i] || {};
        var page = str(hit.page);
        var anchor = str(hit.anchor);
        var k = page + '#' + anchor;
        var entry = known[k];
        if (!entry || !ANCHOR_RE.test(anchor) || seen[k]) continue;
        seen[k] = true;
        var formatted = hit._formatted || {};
        var body = parseHighlighted(str(formatted.body));
        var hasHit = false;
        for (var j = 0; j < body.length; j++) if (body[j].hit) hasHit = true;
        out.push({
          key: k,
          href: hrefFor(page, anchor),
          title: entry.t,
          subtitle: entry.s,
          titleParts: parseHighlighted(str(formatted.title) || entry.t),
          snippet: hasHit ? body : undefined,
        });
      }
      return out;
    }

    function HeadbandError(message, status, retryAfter) {
      this.message = message;
      this.status = status;
      this.retryAfter = retryAfter;
    }

    function retryable(err) {
      if (!(err instanceof HeadbandError)) return false;
      if (err.status === 0) return true;
      if (err.status !== 502 && err.status !== 503 && err.status !== 504) return false;
      if (err.retryAfter === null || err.retryAfter === undefined) return true;
      var v = String(err.retryAfter).trim();
      return /^\d+$/.test(v) && Number(v) <= 2;
    }

    function attempt(body, retry) {
      var controller = typeof AbortController === 'function' ? new AbortController() : null;
      var timedOut = false;
      var timer = setTimeout(function () {
        timedOut = true;
        if (controller) controller.abort();
      }, TIMEOUT_MS);
      var headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key };
      if (retry) headers['x-hb-retry'] = '1';
      var request = Promise.resolve()
        .then(function () {
          return fetchFn(host + '/v1/search', {
            method: 'POST',
            headers: headers,
            body: JSON.stringify(body),
            signal: controller ? controller.signal : undefined,
          });
        })
        .then(
          function (res) {
            if (!res.ok) throw new HeadbandError('status ' + res.status, res.status, res.headers && res.headers.get ? res.headers.get('retry-after') : null);
            return res.json().catch(function () {
              throw new HeadbandError(timedOut ? 'timeout' : 'unreadable body', timedOut ? 0 : 200, null);
            });
          },
          function () {
            throw new HeadbandError(timedOut ? 'timeout' : 'network', 0, null);
          }
        );
      // A fetch that ignores the abort still loses to the timeout.
      var hardStop;
      var deadline = new Promise(function (_, reject) {
        hardStop = setTimeout(function () { reject(new HeadbandError('timeout', 0, null)); }, TIMEOUT_MS + 50);
      });
      return Promise.race([request, deadline]).then(
        function (v) { clearTimeout(timer); clearTimeout(hardStop); return v; },
        function (e) { clearTimeout(timer); clearTimeout(hardStop); throw e; }
      );
    }

    /** One attempt, and one retry after 100 to 300 ms on a network error, timeout or 502/503/504. */
    function searchRequest(body) {
      return attempt(body, false).catch(function (err) {
        var t = now();
        if (!retryable(err) || t - lastRetry < RETRY_WINDOW_MS) throw err;
        lastRetry = t;
        return sleep(100 + random() * 200).then(function () { return attempt(body, true); });
      });
    }

    /**
     * The answer for a query: Headband's hits, the version-scoped local index,
     * or the title filter with the reason. Resolves, never rejects.
     */
    function search(query) {
      var q = query.trim();
      if (!q) return Promise.resolve({ source: 'titles', reason: 'empty-query', results: titleResults(q) });
      if (!hasClient) {
        if (hasLocalIndex) {
          return loadLocalIndex().then(function (records) {
            if (!records) return { source: 'titles', reason: 'no-client', results: titleResults(q) };
            var results = localIndexResults(records, q);
            if (results.length === 0) return { source: 'titles', reason: 'no-hits', results: titleResults(q) };
            return { source: 'local-index', results: results };
          });
        }
        return Promise.resolve({ source: 'titles', reason: 'no-client', results: titleResults(q) });
      }
      return searchRequest({
        index: config.index,
        q: q,
        limit: LIMIT,
        attributesToRetrieve: ['id', 'page', 'anchor', 'title'],
        attributesToHighlight: ['title', 'body'],
        attributesToCrop: ['body'],
        cropLength: 16,
        highlightPreTag: HL_PRE,
        highlightPostTag: HL_POST,
      }).then(
        function (response) {
          if (!response || !Array.isArray(response.hits)) {
            return { source: 'titles', reason: 'failed', results: titleResults(q) };
          }
          var results = headbandResults(response.hits);
          if (results.length === 0) return { source: 'titles', reason: 'no-hits', results: titleResults(q) };
          return { source: 'headband', results: results };
        },
        function () {
          return { source: 'titles', reason: 'failed', results: titleResults(q) };
        }
      );
    }

    /**
     * What the list shows. Headband's (or local index's) answer for this query;
     * while its search is on its way, hits for the query this one extends
     * ("confi" while "config" is sent), until the search is slow. Otherwise the
     * title filter for what is typed.
     */
    function shown(state) {
      var q = state.query.trim();
      var answer = state.answer;
      var view = { results: titleResults(q), fromHeadband: false, degraded: false, forQuery: q };
      if ((!hasClient && !hasLocalIndex) || !q || !answer) return view;
      if (answer.query === q) {
        return {
          results: answer.results,
          fromHeadband: answer.source === 'headband',
          degraded: answer.reason === 'failed',
          forQuery: q,
        };
      }
      if ((answer.source === 'headband' || answer.source === 'local-index') && answer.results.length > 0 && q.indexOf(answer.query) === 0 && state.slowQuery !== q) {
        return { results: answer.results, fromHeadband: answer.source === 'headband', degraded: false, forQuery: answer.query };
      }
      return view;
    }

    /** Wakes the engine behind the index when the box opens. A hint: never throws. */
    function warm() {
      if (!hasClient) {
        if (hasLocalIndex) loadLocalIndex();
        return;
      }
      var t = now();
      if (t - lastWarm < WARM_WINDOW_MS) return;
      lastWarm = t;
      var auth = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key };
      Promise.resolve()
        .then(function () {
          return fetchFn(host + '/v1/warm', {
            method: 'POST',
            headers: auth,
            body: JSON.stringify({ indexes: [config.index], level: 'focus' }),
          });
        })
        .catch(function () {})
        .then(function () {
          // Caches the search's CORS preflight now, so the first search does not wait for it.
          return fetchFn(host + '/v1/search', { method: 'OPTIONS', headers: auth });
        })
        .catch(function () {});
    }

    return {
      hasClient: hasClient,
      hasLocalIndex: hasLocalIndex,
      search: search,
      shown: shown,
      warm: warm,
      titleResults: titleResults,
      headbandResults: headbandResults,
      parseHighlighted: parseHighlighted,
      hrefFor: hrefFor,
    };
  }

  if (typeof document === 'undefined') {
    // Node (tests): expose the core only.
    root.__vuraDocsSearch = { createCore: createCore, config: CONFIG };
    return;
  }
  if (root.__vuraDocsSearch) return;
  root.__vuraDocsSearch = { createCore: createCore, config: CONFIG };

  // --- the box -------------------------------------------------------------

  var core = createCore(CONFIG);
  var overlay, input, list, note;
  var state = { query: '', answer: null, slowQuery: null };
  var view = { results: [], fromHeadband: false, degraded: false, forQuery: '' };
  var chosen = null;
  var timers = { send: 0, slow: 0 };
  /** A query whose Enter waits for its own answer, or null. */
  var pendingEnter = null;
  /** What had focus before the box opened, to give it back on close. */
  var returnFocus = null;

  function isOpen() {
    return !!overlay && overlay.classList.contains('open');
  }

  function ensureModal() {
    if (overlay) return;
    var placeholder = CONFIG && CONFIG.version ? 'Search v' + CONFIG.version + ' docs' : 'Search docs';
    overlay = document.createElement('div');
    overlay.className = 'ds-overlay';
    overlay.innerHTML =
      '<div class="ds-panel" role="dialog" aria-modal="true" aria-label="' + placeholder + '">' +
      '<div class="ds-input-row">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>' +
      '<input class="ds-input" type="search" placeholder="' + placeholder + '" aria-label="' + placeholder + '" autocomplete="off" spellcheck="false" role="combobox" aria-expanded="true" aria-controls="ds-results" aria-autocomplete="list">' +
      '<button class="ds-esc" type="button" aria-label="Close search">esc</button>' +
      '</div>' +
      '<p class="ds-note" role="status" hidden>Full-text search did not answer, so these are page titles only.</p>' +
      '<ul class="ds-results" id="ds-results" role="listbox" aria-label="Search results"></ul>' +
      '</div>';
    document.body.appendChild(overlay);
    input = overlay.querySelector('.ds-input');
    list = overlay.querySelector('.ds-results');
    note = overlay.querySelector('.ds-note');
    overlay.setAttribute('data-headband', core.hasClient ? 'on' : 'off');

    overlay.addEventListener('mousedown', function (e) {
      if (e.target === overlay) close();
    });
    overlay.querySelector('.ds-esc').addEventListener('click', close);
    input.addEventListener('input', function () {
      chosen = null;
      setQuery(input.value);
    });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
      else if (e.key === 'Enter') {
        if (e.isComposing) return;
        e.preventDefault();
        var q = state.query.trim();
        if (view.forQuery !== q) {
          // The list still shows the answer for a query this one extends. Enter
          // never opens that: it searches what is typed now and opens its answer.
          pendingEnter = q;
          clearTimeout(timers.send);
          send(q);
          return;
        }
        var r = view.results[activeIndex()];
        if (r) go(r.href);
      }
    });
    // Escape from anywhere in the dialog, and Tab stays inside it.
    overlay.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      else if (e.key === 'Tab') {
        var focusable = [input, overlay.querySelector('.ds-esc')];
        var at = focusable.indexOf(document.activeElement);
        e.preventDefault();
        focusable[(at + (e.shiftKey ? -1 : 1) + focusable.length) % focusable.length].focus();
      }
    });
    list.addEventListener('mousemove', function (e) {
      var li = e.target.closest && e.target.closest('.ds-item');
      if (!li) return;
      var k = li.getAttribute('data-key');
      if (k !== chosen) {
        chosen = k;
        markActive();
      }
    });
    list.addEventListener('click', function (e) {
      var a = e.target.closest && e.target.closest('a');
      if (a) close();
    });
  }

  function go(href) {
    close();
    root.location.href = href;
  }

  function open() {
    returnFocus = document.activeElement;
    ensureModal();
    overlay.classList.add('open');
    document.documentElement.classList.add('ds-locked');
    input.value = '';
    state = { query: '', answer: null, slowQuery: null };
    chosen = null;
    pendingEnter = null;
    render();
    input.focus();
    // A freshly appended modal can refuse focus before its first layout.
    requestAnimationFrame(function () { if (isOpen()) input.focus(); });
    core.warm();
  }

  function close() {
    if (!overlay) return;
    overlay.classList.remove('open');
    document.documentElement.classList.remove('ds-locked');
    clearTimeout(timers.send);
    clearTimeout(timers.slow);
    pendingEnter = null;
    if (returnFocus && returnFocus.focus && returnFocus !== document.body) returnFocus.focus();
    returnFocus = null;
  }

  function setQuery(value) {
    var q = value.trim();
    state.query = value;
    pendingEnter = null;
    clearTimeout(timers.send);
    clearTimeout(timers.slow);
    render();
    if (!q || (!core.hasClient && !core.hasLocalIndex)) return;
    timers.slow = setTimeout(function () {
      state.slowQuery = q;
      render();
    }, SLOW_MS);
    timers.send = setTimeout(function () { send(q); }, DEBOUNCE_MS);
  }

  function send(q) {
    core.search(q).then(function (answer) {
      // An answer for a query no longer typed is dropped.
      if (!isOpen() || state.query.trim() !== q) return;
      clearTimeout(timers.slow);
      answer.query = q;
      state.answer = answer;
      render();
      if (pendingEnter === q) {
        pendingEnter = null;
        var r = view.results[activeIndex()];
        if (r) go(r.href);
      }
    });
  }

  function activeIndex() {
    if (!chosen) return 0;
    for (var i = 0; i < view.results.length; i++) if (view.results[i].key === chosen) return i;
    return 0;
  }

  function move(delta) {
    var n = view.results.length;
    if (!n) return;
    chosen = view.results[(activeIndex() + delta + n) % n].key;
    markActive();
  }

  function markActive() {
    var items = list.querySelectorAll('.ds-item');
    var active = activeIndex();
    for (var i = 0; i < items.length; i++) {
      var on = i === active;
      items[i].classList.toggle('selected', on);
      items[i].setAttribute('aria-selected', on ? 'true' : 'false');
      if (on) {
        input.setAttribute('aria-activedescendant', items[i].id);
        if (items[i].scrollIntoView) items[i].scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function appendParts(el, parts) {
    for (var i = 0; i < parts.length; i++) {
      if (parts[i].hit) {
        var m = document.createElement('mark');
        m.textContent = parts[i].text;
        el.appendChild(m);
      } else {
        el.appendChild(document.createTextNode(parts[i].text));
      }
    }
  }

  function render() {
    view = core.shown(state);
    list.textContent = '';
    note.hidden = !view.degraded;
    overlay.setAttribute('data-source', view.fromHeadband ? 'headband' : 'titles');
    var q = state.query.trim();
    if (!view.results.length) {
      var empty = document.createElement('li');
      empty.className = 'ds-empty';
      empty.setAttribute('role', 'presentation');
      empty.textContent = q ? 'No results for \u201c' + q + '\u201d' : 'No pages';
      list.appendChild(empty);
      input.removeAttribute('aria-activedescendant');
      return;
    }
    for (var i = 0; i < view.results.length; i++) {
      var r = view.results[i];
      var li = document.createElement('li');
      li.className = 'ds-item';
      li.id = 'ds-option-' + i;
      li.setAttribute('role', 'option');
      li.setAttribute('data-key', r.key);
      var a = document.createElement('a');
      a.href = r.href;
      a.tabIndex = -1;
      var top = document.createElement('span');
      top.className = 'ds-item-top';
      var title = document.createElement('span');
      title.className = 'ds-item-title';
      appendParts(title, r.titleParts || [{ text: r.title, hit: false }]);
      var sub = document.createElement('span');
      sub.className = 'ds-item-sub';
      sub.textContent = r.subtitle;
      top.appendChild(title);
      top.appendChild(sub);
      a.appendChild(top);
      if (r.snippet) {
        var snip = document.createElement('span');
        snip.className = 'ds-item-snippet';
        appendParts(snip, r.snippet);
        a.appendChild(snip);
      }
      li.appendChild(a);
      list.appendChild(li);
    }
    markActive();
  }

  function isTyping(el) {
    return el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
  }

  document.addEventListener('keydown', function (e) {
    if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !isTyping(e.target) && !isOpen()) {
      e.preventDefault();
      open();
    } else if ((e.key === 'k' || e.key === 'K') && (e.metaKey || e.ctrlKey) && !e.altKey) {
      e.preventDefault();
      if (isOpen()) close();
      else open();
    }
  });

  function bind() {
    var buttons = document.querySelectorAll('.search-trigger');
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].hidden = false;
      buttons[i].addEventListener('click', open);
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})(typeof window !== 'undefined' ? window : globalThis);
