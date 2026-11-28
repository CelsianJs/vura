// The docs search step at the end of build.mjs.
//
// 1. Builds the records from the pages the build just wrote (records.mjs).
// 2. Writes /search.js: the search box (../search.js) with its config inlined:
//    the search key (production builds only have one), the host, the index and
//    the title filter's entries.
// 3. On a Vercel production build with VURA_DOCS_ADMIN_KEY, or when
//    DOCS_SEARCH_SYNC=1 asks for it, syncs the index on Headband (sync.mjs).
//    Every other build skips the sync with one line.
//
// Nothing here fails the build. Records that do not look whole leave the live
// index as it is, and a failed sync warns: the box then still searches the
// index it had, and the title filter still works.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOCS_SEARCH_DEFAULT_HOST, DOCS_SEARCH_INDEX } from './config.mjs';
import { buildDocsRecords, docsPagesFromNav, titleEntries } from './records.mjs';
import { recordsProblem, syncDocsIndex, syncPlan } from './sync.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
/** Marks where build-step inlines the config in ../search.js. */
export const CONFIG_MARKER = '/*@vura-docs-search-config*/null';
/** The whole sync, end to end. A build never waits longer than this for it. */
const OVERALL_TIMEOUT_MS = 120_000;

/**
 * This build's version: its commit's time, so builds of later commits are newer
 * whatever order they finish in. The build's own clock when git cannot say.
 */
export function buildVersion() {
  try {
    const t = Number(
      execFileSync('git', ['log', '-1', '--format=%ct', 'HEAD'], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    );
    if (Number.isInteger(t) && t > 0) return t;
  } catch {
    // No git in this build: fall back to the clock.
  }
  return Math.floor(Date.now() / 1000);
}

/** The browser's search key, or "" when this build has none (local, previews, CI). */
export function searchKey(env) {
  const key = env.VURA_DOCS_SEARCH_KEY?.trim() ?? '';
  return /^hb_src_\S+$/.test(key) ? key : '';
}

/** ../search.js with its config inlined. */
export function renderSearchScript(config) {
  const src = readFileSync(join(ROOT, 'search.js'), 'utf8');
  if (!src.includes(CONFIG_MARKER)) throw new Error('docs search: search.js lost its config marker');
  // U+2028/2029 are line breaks inside a script's string literal on old engines.
  const json = JSON.stringify(config).replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);
  // A function, so a "$'" or "$&" in a docs title is text, not a replacement pattern.
  return src.replace(CONFIG_MARKER, () => json);
}

/**
 * @param {{ staticDir: string, groups: { label: string, items: [string, string][] }[],
 *           env?: Record<string, string | undefined>, fetch?: typeof fetch,
 *           log?: (msg: string) => void, warn?: (msg: string) => void }} opts
 */
export async function runDocsSearch(opts) {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((m) => console.log(`[docs-search] ${m}`));
  const warn = opts.warn ?? ((m) => console.warn(`[docs-search] warning: ${m}`));
  const pages = docsPagesFromNav(opts.groups);

  let records = [];
  let problem = null;
  try {
    records = buildDocsRecords(pages, (id) =>
      readFileSync(join(opts.staticDir, id.replace(/^\//, ''), 'index.html'), 'utf8')
    );
    problem = recordsProblem(records, pages);
  } catch (err) {
    problem = err instanceof Error ? err.message : String(err);
  }
  const withBody = records.filter((r) => r.body.length > 0).length;
  log(`${records.length} records from ${pages.length} pages, ${withBody} with body text`);

  // The title filter: every record's title when the records are whole, else the sidebar.
  const titles = problem
    ? pages.map((p) => ({ p: p.id, a: '', t: p.title, s: p.group }))
    : titleEntries(records);
  const key = searchKey(env);
  writeFileSync(
    join(opts.staticDir, 'search.js'),
    renderSearchScript({
      key,
      host: env.VURA_DOCS_SEARCH_URL?.trim() || DOCS_SEARCH_DEFAULT_HOST,
      index: DOCS_SEARCH_INDEX,
      titles,
    })
  );
  log(`search.js written: ${titles.length} title entries, ${key ? 'searches Headband' : 'title filter only (no search key)'}`);

  const plan = syncPlan(env);
  if (!plan.run) {
    if (problem) warn(`the built docs do not look whole: ${problem}`);
    log(`sync skipped: ${plan.reason}`);
    return { records, problem, synced: false };
  }
  if (problem) {
    warn(`the docs search index was not updated: the built docs do not look whole, so the index is left as it is: ${problem}`);
    return { records, problem, synced: false };
  }

  const version = buildVersion();
  // Past the overall limit the sync is aborted, not just abandoned: no request
  // it has not sent yet goes out, so it cannot write or delete after the warning.
  const stop = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      stop.abort();
      reject(new Error(`gave up after ${OVERALL_TIMEOUT_MS / 1000} s`));
    }, OVERALL_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    const result = await Promise.race([
      syncDocsIndex(
        { host: plan.host, adminKey: plan.adminKey, index: DOCS_SEARCH_INDEX, records, version, signal: stop.signal },
        { fetch: opts.fetch ?? fetch }
      ),
      timeout,
    ]);
    if (result.skipped) {
      log(`index ${DOCS_SEARCH_INDEX} left as it is: ${result.skipped}`);
      return { records, problem, synced: false };
    }
    log(`index ${DOCS_SEARCH_INDEX} at version ${version}: ${result.written} written, ${result.deleted} stale removed`);
    return { records, problem, synced: true };
  } catch (err) {
    warn(`the docs search index was not updated: ${err instanceof Error ? err.message : String(err)}`);
    return { records, problem, synced: false };
  } finally {
    clearTimeout(timer);
  }
}
