/**
 * The request and reply types an API route handler receives. `ThenRequest`,
 * `ThenReply` and `ThenHandler` are the pre-rename names, kept as deprecated
 * aliases of the same types.
 */

import type { CelsianRequest, CelsianReply } from '@celsian/core';

/**
 * The request an API route handler receives: a `CelsianRequest` whose `body`
 * is the parsed body (see `applyThenCompat`).
 */
export type VuraRequest = CelsianRequest & {
  body?: unknown;
  /** Validated + coerced query (set by celsian when a `schema.query` is declared). */
  parsedQuery?: unknown;
  validated?: { body: unknown; query: unknown; params: unknown };
};

/** The reply an API route handler receives. */
export type VuraReply = CelsianReply;

/** An API route method handler, such as a route module's `GET` export. */
export type VuraHandler = (req: VuraRequest, reply: VuraReply) => unknown | Promise<unknown>;

/** @deprecated Use `VuraRequest`, the same type. */
export type ThenRequest = VuraRequest;

/** @deprecated Use `VuraReply`, the same type. */
export type ThenReply = VuraReply;

/** @deprecated Use `VuraHandler`, the same type. */
export type ThenHandler = VuraHandler;

/**
 * Patch the VuraRequest body delta onto a CelsianRequest (in place, per request).
 *
 * CelsianRequest extends Web Request, so `body` is a getter on the Request
 * prototype returning the raw ReadableStream (or null on GET). We shadow it
 * unconditionally with an instance property getter that returns parsedBody —
 * defineProperty on the instance always wins over prototype getters in JS
 * property lookup.
 *
 * req.body always aliases parsedBody (undefined when no parsed body, e.g. GET).
 */
export function applyThenCompat(req: CelsianRequest): VuraRequest {
  const r = req as VuraRequest;
  // Unconditional install — covers GET (body=null), POST with body, and any
  // re-patched request. configurable:true keeps the shim idempotent on retries.
  Object.defineProperty(r, 'body', {
    get: () => (r as CelsianRequest).parsedBody,
    configurable: true,
    enumerable: false,
  });
  return r;
}
