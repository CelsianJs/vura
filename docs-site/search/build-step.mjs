// The docs search step at the end of build.mjs.
//
// 1. Builds the records from the pages the build just wrote (records.mjs).
// 2. Writes <prefix>/search-index.json (scoped to this version only) and
//    <prefix>/search.js (../search.js with its version-scoped config inlined).
// 3. On a Vercel production build for the latest unprefixed docs with
//    VURA_DOCS_ADMIN_KEY, or when DOCS_SEARCH_SYNC=1 asks for it, syncs the
//    index on Headband (sync.mjs). Archived versions never touch Headband.
//
// Nothing here fails the build. Records that do not look whole leave the live
// index as it is, and a failed sync warns: the box then still searches the
// index it had, and the title filter still works.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

function prefixGroups(groups, routePrefix) {
  if (!routePrefix) return groups;
  const cleanPrefix = routePrefix.replace(/\/+$/, '');
  return groups.map((group) => ({
    label: group.label,
    items: group.items.map(([route, label]) => [
      route === '/' ? `${cleanPrefix}/` : `${cleanPrefix}${route}`,
      label,
    ]),
  }));
}

/**
 * @param {{
 *   staticDir: string,
 *   groups: { label: string, items: [string, string][] }[],
 *   routePrefix?: string,
 *   versionId?: string,
 *   versionExact?: string,
 *   syncHeadband?: boolean,
 *   useHeadbandKey?: boolean,
 *   env?: Record<string, string | undefined>,
 *   fetch?: typeof fetch,
 *   log?: (msg: string) => void,
 *   warn?: (msg: string) => void,
 * }} opts
 */
export async function runDocsSearch(opts) {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((m) => console.log(`[docs-search] ${m}`));
  const warn = opts.warn ?? ((m) => console.warn(`[docs-search] warning: ${m}`));
  const routePrefix = (opts.routePrefix ?? '').replace(/\/+$/, '');
  const versionId = opts.versionId ?? '';
  const isDefaultLatest = routePrefix === '';
  const allowSync = opts.syncHeadband ?? isDefaultLatest;
  const allowKey = opts.useHeadbandKey ?? isDefaultLatest;
  const outSubdir = routePrefix ? routePrefix.replace(/^\//, '') : '';
  const scriptRel = outSubdir ? `${outSubdir}/search.js` : 'search.js';
  const indexRel = outSubdir ? `${outSubdir}/search-index.json` : 'search-index.json';
  const indexUrl = `/${indexRel}`;
  const indexUid = isDefaultLatest
    ? DOCS_SEARCH_INDEX
    : `${DOCS_SEARCH_INDEX}-v${(versionId || outSubdir).replace(/[^A-Za-z0-9_-]/g, '_')}`;

  const pages = docsPagesFromNav(prefixGroups(opts.groups, routePrefix));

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
  const scopeLabel = routePrefix ? ` (${routePrefix})` : '';
  log(`${records.length} records from ${pages.length} pages${scopeLabel}, ${withBody} with body text`);

  // The title filter: every record's title when the records are whole, else the sidebar.
  const titles = problem
    ? pages.map((p) => ({ p: p.id, a: '', t: p.title, s: p.group }))
    : titleEntries(records);
  const key = allowKey ? searchKey(env) : '';

  const indexDest = join(opts.staticDir, indexRel);
  mkdirSync(dirname(indexDest), { recursive: true });
  writeFileSync(
    indexDest,
    JSON.stringify({
      version: versionId || 'latest',
      exact: opts.versionExact || undefined,
      prefix: routePrefix || '/',
      records: problem ? [] : records,
    })
  );

  const scriptDest = join(opts.staticDir, scriptRel);
  writeFileSync(
    scriptDest,
    renderSearchScript({
      key,
      host: env.VURA_DOCS_SEARCH_URL?.trim() || DOCS_SEARCH_DEFAULT_HOST,
      index: indexUid,
      indexUrl,
      ...(versionId ? { version: versionId } : {}),
      titles,
    })
  );
  log(`${scriptRel} written: ${titles.length} title entries, ${key ? 'searches Headband' : `local index (${indexUrl}) + title filter`}`);

  if (!allowSync) {
    if (problem) warn(`the built docs${scopeLabel} do not look whole: ${problem}`);
    return { records, problem, synced: false, scriptRel, indexRel };
  }

  const plan = syncPlan(env);
  if (!plan.run) {
    if (problem) warn(`the built docs do not look whole: ${problem}`);
    log(`sync skipped: ${plan.reason}`);
    return { records, problem, synced: false, scriptRel, indexRel };
  }
  if (problem) {
    warn(`the docs search index was not updated: the built docs do not look whole, so the index is left as it is: ${problem}`);
    return { records, problem, synced: false, scriptRel, indexRel };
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
      return { records, problem, synced: false, scriptRel, indexRel };
    }
    log(`index ${DOCS_SEARCH_INDEX} at version ${version}: ${result.written} written, ${result.deleted} stale removed`);
    return { records, problem, synced: true, scriptRel, indexRel };
  } catch (err) {
    warn(`the docs search index was not updated: ${err instanceof Error ? err.message : String(err)}`);
    return { records, problem, synced: false, scriptRel, indexRel };
  } finally {
    clearTimeout(timer);
  }
}
