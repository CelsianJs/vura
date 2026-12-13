import type { VuraRequest } from './handler.js';

// The route, hooks and entry may be three separate bundles. Only the key is
// shared; the request owns the queue. Generated entries in hooks.ts just open
// this slot and invoke its finish function, without importing the runtime.
const AFTER = Symbol.for('vura.after');
type Job = () => unknown;
type ActiveRequest = {
  [AFTER]?: { jobs: Job[]; finish(): Promise<void> } | null;
  __cf_ctx?: { waitUntil(work: Promise<unknown>): void };
};

/** @internal Open registration before the first API hook. */
export function beginAfter(req: object): void {
  if (Object.hasOwn(req, AFTER)) throw new Error('[vura] Request lifecycle already active');
  Object.defineProperty(req, AFTER, { value: null, writable: true, configurable: true });
}

/** @internal A router error can reach onError/onResponse before onRequest. */
export function ensureAfter(req: object): void {
  if (!Object.hasOwn(req, AFTER)) beginAfter(req);
}

/** @internal Close registration before invoking any user code, exactly once. */
export function finishAfter(req: object): Promise<void> | undefined {
  const active = req as ActiveRequest;
  const queue = active[AFTER];
  delete active[AFTER];
  return queue?.finish();
}

function report(error: unknown): void {
  console.error('[vura] request completion error', error);
}

async function drain(jobs: Job[], ctx: ActiveRequest['__cf_ctx']): Promise<void> {
  const work = Promise.all(jobs.map(job => Promise.resolve().then(job).catch(report)));
  if (typeof ctx?.waitUntil === 'function') {
    try {
      ctx.waitUntil(work);
      return;
    } catch (error) {
      // A context that refused the work is not a reason to lose it.
      console.error('[vura] waitUntil failed; awaiting request completion', error);
    }
  }
  await work;
}

/** Schedule a callback after this API request's response hooks, including on errors. */
export function after(req: VuraRequest, callback: Job): void {
  if (typeof callback !== 'function') throw new TypeError('[vura] after requires a callback');
  const active = req as ActiveRequest;
  if (!req || !Object.hasOwn(req, AFTER)) {
    throw new Error('[vura] after and waitUntil require an active API request');
  }
  if (!active[AFTER]) {
    const jobs: Job[] = [];
    active[AFTER] = { jobs, finish: () => drain(jobs, active.__cf_ctx) };
  }
  active[AFTER].jobs.push(callback);
}

/** Track already-started work. Observe rejection now, even if the handler is still awaiting I/O. */
export function waitUntil(req: VuraRequest, promise: PromiseLike<unknown>): void {
  if (typeof promise?.then !== 'function') throw new TypeError('[vura] waitUntil requires a promise');
  const observed = Promise.resolve(promise).catch(report);
  after(req, () => observed);
}
