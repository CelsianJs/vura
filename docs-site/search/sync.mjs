// Build-time only: brings the docs search index in step with the docs a build
// just wrote, through Headband's portable API. Ported from Headband's own docs
// search (src/lib/docs-search/sync.ts in the Headband repo).
//
// Order: create the index if it is missing, apply its settings, read the ids it
// holds, write every record (a write replaces a document whole), wait for that
// write, then delete the ids the docs no longer have. A search between steps
// sees the old docs or the new ones, never an empty index. Every request has a
// timeout; any failure throws and changes nothing further.
//
// Two production builds can finish out of order. Every document carries the
// `version` of the build that wrote it (its commit time), so a sync whose
// version is older than one the index already holds writes nothing, and a sync
// never deletes a document a newer build wrote. Two syncs whose few seconds
// overlap exactly can still leave the older docs; the next production build
// corrects that.
import { DOCS_SEARCH_DEFAULT_HOST, DOCS_SEARCH_SETTINGS } from './config.mjs';

/** Most JSON per write request. The docs are far smaller, so this is one request. */
const WRITE_BATCH_BYTES = 2 * 1024 * 1024;
/** Ids per read when listing what the index holds. */
const READ_PAGE = 1000;

export class DocsSyncError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'DocsSyncError';
    this.status = status;
  }
}

/**
 * Whether this build syncs the index: a Vercel production build with the admin
 * key, or a run someone asked for with DOCS_SEARCH_SYNC=1. Previews and local
 * builds never touch it, because their docs are not the live docs.
 */
export function syncPlan(env) {
  const asked = env.DOCS_SEARCH_SYNC === '1';
  if (env.VERCEL_ENV !== 'production' && !asked) {
    return { run: false, reason: 'not a production build (DOCS_SEARCH_SYNC=1 runs it anyway)' };
  }
  const adminKey = env.VURA_DOCS_ADMIN_KEY?.trim() ?? '';
  if (!adminKey) return { run: false, reason: 'VURA_DOCS_ADMIN_KEY is not set' };
  if (!/^hb_adm_\S+$/.test(adminKey)) {
    return { run: false, reason: 'VURA_DOCS_ADMIN_KEY is not an admin key' };
  }
  const host = env.VURA_DOCS_SEARCH_URL?.trim() || DOCS_SEARCH_DEFAULT_HOST;
  return { run: true, adminKey, host };
}

/**
 * Why these records must not replace the index, or null when they look whole.
 * Guards against a page shell change or a broken build emptying the live
 * search: every page needs a record, most pages need prose, and so do most
 * anchors.
 */
export function recordsProblem(records, pages) {
  if (pages.length === 0) return 'the docs sidebar has no pages';
  const tops = new Set(records.filter((r) => r.anchor === '').map((r) => r.page));
  const missing = pages.filter((p) => !tops.has(p.id)).map((p) => p.id);
  if (missing.length > 0) return `no record for ${missing.length} pages: ${missing.join(', ')}`;
  const pagesWithText = pages.filter((p) =>
    records.some((r) => r.page === p.id && r.body.length > 0)
  ).length;
  if (pagesWithText < Math.ceil(pages.length * 0.9)) {
    return `only ${pagesWithText} of ${pages.length} pages have any body text`;
  }
  const anchors = records.filter((r) => r.anchor !== '');
  if (anchors.length < pages.length) {
    return `only ${anchors.length} anchors across ${pages.length} pages: the headings lost their ids`;
  }
  const anchorsWithText = anchors.filter((r) => r.body.length > 0 || r.code.length > 0).length;
  if (anchorsWithText < Math.ceil(anchors.length * 0.75)) {
    return `only ${anchorsWithText} of ${anchors.length} anchors have any text`;
  }
  return null;
}

/** The records in order, cut into batches of at most `maxBytes` of JSON (one record at least). */
export function byteBatches(records, maxBytes) {
  const batches = [];
  let batch = [];
  let bytes = 2;
  for (const r of records) {
    const size = Buffer.byteLength(JSON.stringify(r)) + 1;
    if (batch.length > 0 && bytes + size > maxBytes) {
      batches.push(batch);
      batch = [];
      bytes = 2;
    }
    batch.push(r);
    bytes += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

/**
 * @param {{ host: string, adminKey: string, index: string, records: object[], version: number,
 *           timeoutMs?: number, taskWaitMs?: number, signal?: AbortSignal }} opts
 * @param {{ fetch: typeof fetch, sleep?: (ms: number) => Promise<void> }} deps
 * @returns {Promise<{ written: number, deleted: number, skipped?: string }>}
 */
export async function syncDocsIndex(opts, deps) {
  const base = opts.host.replace(/\/+$/, '');
  const timeoutMs = opts.timeoutMs ?? 40_000;
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const index = encodeURIComponent(opts.index);

  async function call(method, path, body) {
    if (opts.signal?.aborted) throw new DocsSyncError(`${method} ${path}: the sync was stopped`);
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = opts.signal && AbortSignal.any ? AbortSignal.any([opts.signal, timeout]) : timeout;
    let res;
    try {
      res = await deps.fetch(`${base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${opts.adminKey}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
      });
    } catch (err) {
      throw new DocsSyncError(`${method} ${path}: ${err instanceof Error ? err.message : 'request failed'}`);
    }
    let json = {};
    try {
      json = (await res.json()) ?? {};
    } catch {
      // A body that is not JSON: the status says enough.
    }
    return { status: res.status, json };
  }

  const fail = (what, r) =>
    new DocsSyncError(
      `${what}: ${r.status} ${String(r.json.code ?? '')} ${String(r.json.error ?? '')}`.trim(),
      r.status
    );

  // 1. The index, created on its first sync. An index that exists answers 409, which is fine.
  const created = await call('POST', '/v1/indexes', { uid: opts.index, primaryKey: 'id' });
  if (created.status >= 300 && created.json.code !== 'index_already_exists') {
    throw fail('create index', created);
  }

  // 2. Settings, every time: they are in code, so the code decides them.
  const settings = await call('PATCH', `/v1/indexes/${index}/settings`, DOCS_SEARCH_SETTINGS);
  if (settings.status >= 300) throw fail('apply settings', settings);

  // 3. The ids the index holds now, with the version that wrote each. A
  // just-created index may not answer yet: it holds none.
  const existing = new Map();
  for (let offset = 0; ; offset += READ_PAGE) {
    const page = await call(
      'GET',
      `/v1/documents?index=${index}&limit=${READ_PAGE}&offset=${offset}&fields=id,version`
    );
    if (page.status === 404 && offset === 0) break;
    if (page.status >= 300) throw fail('list documents', page);
    const results = Array.isArray(page.json.results) ? page.json.results : [];
    for (const doc of results) {
      if (doc.id === undefined || doc.id === null) continue;
      existing.set(String(doc.id), typeof doc.version === 'number' ? doc.version : 0);
    }
    if (results.length < READ_PAGE) break;
  }
  const newest = Math.max(0, ...existing.values());
  if (newest > opts.version) {
    return {
      written: 0,
      deleted: 0,
      skipped: `a newer build (version ${newest}) already synced; this one is ${opts.version}`,
    };
  }

  // 4. Every record, then wait for the engine to take the last write.
  const docs = opts.records.map((r) => ({ ...r, version: opts.version }));
  let lastTask;
  for (const batch of byteBatches(docs, WRITE_BATCH_BYTES)) {
    const write = await call('POST', `/v1/documents?index=${index}&primaryKey=id`, batch);
    if (write.status >= 300) throw fail('write documents', write);
    lastTask = write.json.taskUid;
  }
  if (lastTask !== undefined && lastTask !== null) await waitForTask(String(lastTask));

  // 5. The ids the docs no longer have, never one a newer build wrote.
  const current = new Set(opts.records.map((r) => r.id));
  const stale = [...existing]
    .filter(([id, version]) => !current.has(id) && version <= opts.version)
    .map(([id]) => id);
  if (stale.length > 0) {
    const del = await call('DELETE', `/v1/documents?index=${index}`, { ids: stale });
    if (del.status >= 300) throw fail('delete stale documents', del);
  }

  return { written: opts.records.length, deleted: stale.length };

  async function waitForTask(taskUid) {
    const deadline = Date.now() + (opts.taskWaitMs ?? 30_000);
    for (;;) {
      const task = await call('GET', `/v1/tasks/${encodeURIComponent(taskUid)}?index=${index}`);
      if (task.status >= 300) throw fail(`read task ${taskUid}`, task);
      const status = String(task.json.status ?? '');
      if (status === 'succeeded') return;
      if (status === 'failed' || status === 'canceled') {
        throw new DocsSyncError(`write documents: task ${taskUid} ${status}: ${task.json.error?.message ?? ''}`);
      }
      if (Date.now() >= deadline) {
        throw new DocsSyncError(`write documents: task ${taskUid} still ${status || 'pending'}`);
      }
      if (opts.signal?.aborted) throw new DocsSyncError(`read task ${taskUid}: the sync was stopped`);
      await sleep(500);
    }
  }
}
