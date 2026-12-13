/**
 * `@celsian/vura-core/build`: the build-time subset of `@celsian/vura-core`.
 *
 * `vura build` imports from here instead of the package root. The root also
 * re-exports the server runtime (Celsian, JWT verification, ISR), about 120
 * more modules that a build never calls. Every name here is the same binding
 * the root exports, from the same module, so there is still one copy.
 */

export { buildManifest, routingOptions } from './manifest.js';
export { checkBodyLimit, checkCacheMaxEntries, checkPublicCacheControl } from './config.js';
export { checkSecurityConfig } from './security-headers.js';
export { build, pruneStaleOutputs } from './build.js';
export { prepareImages } from './image-build.js';
export { staticPathBuiltins } from './static-path-builtins.js';
export { matchDevPage } from './static-paths.js';
export { NODE_REQUIRE_BANNER } from './node-builtins.js';
export { NOT_FOUND_HTML } from './not-found-html.js';
export { createBuildCache, hashKey } from './build-cache.js';
export { precompressStaticAssets } from './precompress.js';
export { vuraBrowserResolvePlugin } from './runtime-shim.js';
export { renderStaticPages, layoutExportsLoader, generateClientPageEntry } from './static-render.js';
export { vuraActionsStubPlugin } from './actions-build.js';

export type { BuildCache, BuildCacheOptions } from './build-cache.js';
export type { VuraConfig, ThenConfig } from './config.js';
