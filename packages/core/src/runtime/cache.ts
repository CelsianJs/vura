/**
 * Vura ISR Cache Engine
 *
 * Wraps what-isr's createCacheEngine with vura-opinionated defaults and wires
 * revalidatePath / revalidateTag into what-framework's revalidation registry so
 * app code can import them from '@celsian/vura-core'.
 *
 */

import { join } from 'node:path';
import { checkCacheMaxEntries } from '../config.js';
import {
  createCacheEngine,
  createMemoryStore,
  createFilesystemStore,
  createRedisStore,
  createRevalidateWebhook,
  createCloudflareCDN,
  createFastlyCDN,
} from 'what-isr';

import {
  setRevalidationHandler,
  getRevalidationHandler,
  revalidatePath as _whatRevalidatePath,
  revalidateTag as _whatRevalidateTag,
} from 'what-framework/server';

// ---------------------------------------------------------------------------
// Init guard
// ---------------------------------------------------------------------------

/**
 * Is a cache engine bound to what-framework's revalidation registry?
 *
 * This asks the registry rather than tracking a `let` of our own. A built
 * server inlines its own copy of this module into every route bundle, so a
 * module-scoped flag is one slot per bundle: `createVuraCache()` set the
 * entry's slot and an API route calling `revalidateTag()` read its own, saw
 * `false`, and logged "no cache is bound; this is a no-op" over a purge that
 * had in fact worked. An operator reading production logs was told their
 * invalidations were broken while they were landing.
 *
 * what-framework's registry is already keyed on `Symbol.for` on globalThis for
 * exactly this reason, so it is the one thing in the process that knows the
 * answer. Asking it is also correct for a handler bound by any route, including
 * a `setRevalidationHandler()` call the app made itself, which the flag never
 * saw.
 */
function hasBoundCache(): boolean {
  return getRevalidationHandler() != null;
}

// ---------------------------------------------------------------------------
// Public re-exports: delegate to what-framework's registry (one per process).
// createVuraCache populates the registry via setRevalidationHandler.
// App code (and tests) can also call setRevalidationHandler directly to swap
// in a different handler (e.g. a spy in tests).
// ---------------------------------------------------------------------------

/**
 * Invalidate a cached path.
 *
 * @precondition createVuraCache() must be called first (or setRevalidationHandler
 * called directly) to bind a live cache engine. The warning fires only when the
 * registry really is empty, so seeing it means the call was genuinely a no-op.
 */
export async function revalidatePath(path: string, options?: Record<string, unknown>): Promise<void> {
  if (!hasBoundCache()) {
    console.warn('[vura] revalidatePath/Tag called before createVuraCache() — no cache is bound; this is a no-op');
  }
  await _whatRevalidatePath(path, options);
}

/**
 * Invalidate all cached entries tagged with `tag`.
 *
 * @precondition createVuraCache() must be called first (or setRevalidationHandler
 * called directly) to bind a live cache engine. The warning fires only when the
 * registry really is empty, so seeing it means the call was genuinely a no-op.
 */
export async function revalidateTag(tag: string, options?: Record<string, unknown>): Promise<void> {
  if (!hasBoundCache()) {
    console.warn('[vura] revalidatePath/Tag called before createVuraCache() — no cache is bound; this is a no-op');
  }
  await _whatRevalidateTag(tag, options);
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface VuraCacheConfig {
  /** Backing store type (default: 'memory') */
  store?: 'memory' | 'filesystem' | 'redis';
  /** Directory for filesystem store (default: .vura/cache) */
  dir?: string;
  /**
   * Redis client instance — vura does NOT own the connection lifecycle.
   * Required when store === 'redis' (createRedisStore throws at construction if absent).
   */
  redisClient?: unknown;
  /** Max in-memory entries for memory store (default: 1000, 0 disables storage) */
  maxEntries?: number;
  /**
   * Shared secret for the POST /__vura/revalidate webhook.
   * If omitted, `webhook` in the return value is `undefined`.
   */
  revalidateSecret?: string;
  /** Optional CDN edge-purge adapter */
  cdn?:
    | { provider: 'cloudflare'; zoneId: string; apiToken: string }
    | { provider: 'fastly'; serviceId: string; apiToken: string };
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/** The Redis key namespace and the folder under `dir`; one value, so both stores move together. */
const CACHE_NAMESPACE = 'vura-isr-v2';

function createVuraMemoryStore(value: number | undefined) {
  const maxEntries = checkCacheMaxEntries(value, 'cache.maxEntries') ?? 1000;
  // What ISR 0.15 declares `max` but reads `maxEntries` at runtime.
  const options = { max: maxEntries, maxEntries };
  return createMemoryStore(options);
}

/**
 * Build a what-isr cache engine configured for vura.
 *
 * Wires engine.revalidatePath / revalidateTag into what-framework's revalidation
 * registry (setRevalidationHandler) so every call to revalidatePath/revalidateTag
 * exported from @celsian/vura-core dispatches to the live engine.
 *
 * @example
 * ```ts
 * // server.ts
 * import { createVuraCache } from '@celsian/vura-core';
 * const { engine, webhook } = createVuraCache({
 *   store: 'filesystem',
 *   revalidateSecret: process.env.VURA_REVALIDATE_SECRET,
 * });
 * ```
 */
export function createVuraCache(config: VuraCacheConfig) {
  // --- store ---
  // what-isr 0.15 calls this option namespace at runtime (its declaration says prefix).
  const redisOptions = { client: config.redisClient, namespace: CACHE_NAMESPACE };
  const store =
    config.store === 'filesystem'
      ? createFilesystemStore({ dir: join(config.dir ?? '.vura/cache', CACHE_NAMESPACE) })
      : config.store === 'redis'
        ? createRedisStore(redisOptions)
        : createVuraMemoryStore(config.maxEntries);

  // --- cdn adapter (optional) ---
  const cdnConfig = config.cdn;
  const cdn =
    cdnConfig?.provider === 'cloudflare'
      ? createCloudflareCDN({ zoneId: cdnConfig.zoneId, apiToken: cdnConfig.apiToken })
      : cdnConfig?.provider === 'fastly'
        ? createFastlyCDN({ serviceId: cdnConfig.serviceId, apiToken: cdnConfig.apiToken })
        : undefined;

  // --- engine ---
  const engine = createCacheEngine({ store, cdn });

  // Wire into what-framework's revalidation registry so both vura's own
  // revalidatePath/revalidateTag and what-framework server-side action
  // invalidation delegate to this engine.
  // NOTE: one registry per process in what-framework, so the last binding wins; one cache per process.
  if (hasBoundCache()) {
    console.warn('[vura] a cache was already bound to revalidatePath/revalidateTag; the previous one no longer receives invalidations');
  }
  setRevalidationHandler({
    revalidatePath: (path, options) =>
      engine.revalidatePath(path, options as Parameters<typeof engine.revalidatePath>[1]),
    revalidateTag: (tag, options) =>
      engine.revalidateTag(tag, options as Parameters<typeof engine.revalidateTag>[1]),
  });

  // --- webhook ---
  // Default what-isr header is 'x-what-revalidate-secret'; vura brands its own.
  const webhook = config.revalidateSecret
    ? createRevalidateWebhook(engine, {
        secret: config.revalidateSecret,
        header: 'x-vura-revalidate-secret',
      })
    : undefined;

  return { engine, webhook, store };
}
