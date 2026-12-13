/**
 * Vura Configuration
 *
 * vura.config.js defines the project's deployment target, page defaults, and API settings.
 */

import type { RouteKind, PageMode } from './manifest.js';

export interface VuraAdapter {
  name: string;
  /** Generate deployment artifacts from the build output */
  buildEnd(ctx: AdapterBuildContext): Promise<void>;
}

export interface AdapterBuildContext {
  /** Path to the built server entry */
  serverEntry: string;
  /** Path to client static assets */
  clientDir: string;
  /** The route manifest */
  manifest: import('./manifest.js').RouteManifest;
  /** Project root */
  projectRoot: string;
  /** Directory for generated artifacts. The CLI moves it to dist after a successful build. */
  outDir: string;
  /** vura.config `security`, for the adapter's generated handlers. */
  security?: import('./security-headers.js').SecurityConfig;
}

/** @deprecated Use `VuraAdapter`, the same type. */
export type ThenAdapter = VuraAdapter;

export interface VuraConfig {
  /** Project root directory (auto-detected) */
  root?: string;

  /** Pages configuration */
  pages?: {
    /** Directory containing page components (default: src/pages) */
    dir?: string;
    /** Default rendering mode for pages (default: static) */
    defaultMode?: PageMode;
  };

  /** API configuration */
  api?: {
    /** Directory containing API route files (default: src/api) */
    dir?: string;
    /** Default deployment kind for API routes (default: serverless) */
    defaultKind?: RouteKind;
    /**
     * Largest request body, in bytes, that API routes accept on the Node
     * server and in `vura dev` (default: Celsian's 1 MiB). A larger body gets
     * a 413. `0` turns the limit off.
     */
    bodyLimit?: number;
  };

  /**
   * Response security headers. Every response gets
   * `X-Content-Type-Options: nosniff`, `Referrer-Policy:
   * strict-origin-when-cross-origin` and `X-Frame-Options: SAMEORIGIN` unless
   * the app sets that header itself. `{ headers: false }` turns them all off;
   * `{ headers: { 'x-frame-options': 'DENY', 'referrer-policy': false } }`
   * changes or removes single ones, and can add others such as
   * `Strict-Transport-Security`.
   */
  security?: import('./security-headers.js').SecurityConfig;

  /** Static file serving on the built-in Node server */
  static?: {
    /**
     * Cache-Control for unhashed files from `public/` (default
     * `public, max-age=0, must-revalidate`, so an edited file is picked up
     * after a redeploy; ETag and Last-Modified make the revalidation a 304).
     * Content-hashed `/_then/` bundles are always `immutable`.
     */
    publicCacheControl?: string;
  };

  /** Deployment adapter */
  adapter?: VuraAdapter;

  /** Vite config overrides */
  vite?: Record<string, unknown>;

  /** Local responsive assets to prepare before the build. */
  images?: import('./image-build.js').ImageConfig;

  /** ISR / on-demand revalidation cache configuration */
  cache?: import('./runtime/cache.js').VuraCacheConfig;

  /** `vura build` output options */
  build?: {
    /** Minify browser bundles (default: true). `vura dev` never minifies. */
    minify?: boolean;
    /**
     * Move modules that several pages' browser bundles share, What Framework
     * among them, into content-hashed chunks that each page preloads
     * (default: false, one self-contained bundle per client or hybrid page).
     * Fewer bytes across a visit, more requests on the first page, so it pays
     * off behind HTTP/2. `vura dev` never splits.
     */
    splitting?: boolean;
    /**
     * Write brotli and gzip copies of compressible static assets for the
     * built-in Node server to send (default: true). Ignored with an adapter.
     */
    precompress?: boolean;
    /**
     * Write server pages, server actions and middleware as Worker functions
     * in `dist/functions/`, and run the middleware in each API function
     * there (default: true). `false` skips them for a deployment that runs
     * only the Node server, and leaves the manifest without a `functions` table.
     */
    workerFunctions?: boolean;
  };
}

/** @deprecated Use `VuraConfig`, the same type. */
export type ThenConfig = VuraConfig;

/**
 * Check a request body limit: a whole number of bytes, 0 or more. Returns it
 * unchanged, or undefined when unset; throws naming `name` otherwise.
 */
export function checkBodyLimit(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `[vura] ${name} must be a whole number of bytes, 0 or more (0 turns the limit off); got ${typeof value === 'string' ? JSON.stringify(value) : String(value)}.`,
    );
  }
  return value;
}

export function checkCacheMaxEntries(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`[vura] ${name} must be a whole number of entries, 0 or more (0 disables storage).`);
  }
  return value;
}

/** Default `static.publicCacheControl`: browsers revalidate, and get a 304. */
export const DEFAULT_PUBLIC_CACHE_CONTROL = 'public, max-age=0, must-revalidate';

/**
 * Check `static.publicCacheControl`: a non-empty single-line Cache-Control
 * value. Returns it unchanged, or undefined when unset; throws naming `name`.
 */
export function checkPublicCacheControl(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '' || /[\r\n\0]/.test(value)) {
    throw new Error(
      `[vura] ${name} must be a non-empty single-line Cache-Control value such as 'public, max-age=3600'; got ${typeof value === 'string' ? JSON.stringify(value) : String(value)}.`,
    );
  }
  return value;
}

/**
 * Define a Vura config with type safety.
 *
 * @example
 * ```ts
 * // vura.config.js
 * import { defineConfig } from '@celsian/vura-core';
 * import { lambdaAdapter } from '@celsian/vura-adapter-lambda';
 *
 * export default defineConfig({
 *   api: { defaultKind: 'serverless' },
 *   adapter: lambdaAdapter({ region: 'us-east-1' }),
 * });
 * ```
 */
export function defineConfig(config: VuraConfig): VuraConfig {
  return config;
}
