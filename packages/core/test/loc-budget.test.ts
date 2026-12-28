import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

function locOf(dir: string): number {
  let total = 0;
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) total += locOf(p);
    else if (e.endsWith('.ts')) total += readFileSync(p, 'utf-8').split('\n').length;
  }
  return total;
}

describe('A1.4 success metric', () => {
  it('vura-core src LOC is below its documented ceiling', () => {
    // v0.2.0 baseline (commit 19d9442) was 5001 LOC.
    // Task 9 (hot routes A2.5): +~335 → ~5336; quality pass → ~5478.
    // Task 11 (A2.6): deleted old tasks.ts (-402), added runtime/tasks.ts
    //   (runTaskOnce + cron wiring + /__tasks admin, +~320) and trimmed
    //   server.ts → actual 5585 as of the Task 11 quality pass.
    // Task 13 (A2.7 auth helpers): reworked auth.ts to dual-seam architecture
    //   (Proxy on reply.headers + sync method wrapping via node:crypto createHmac;
    //   removed async Web Crypto, added plain-object/string-return coverage) → actual 5860.
    // Client-mount fix (2026-06-11): generateClientPageEntry in static-render.ts
    //   (+~29 — browser entry wrapper so client/hybrid bundles actually call
    //   mount/hydrate) → actual 5882.
    // A3 truthfulness fixes (2026-06-11): array tag parsing in manifest.ts
    //   (+13 lines) + schema.query→querystring mapping in api-app.ts (+3 lines)
    //   → actual 5935. Ceiling 5970 leaves ~35 headroom.
    // v0.4.x backlog Task 3 (2026-06-11): ws Origin allowlist — new
    //   runtime/ws-upgrade.ts (isOriginAllowed, mostly JSDoc rationale) +
    //   403 rejection in server.ts upgrade handler → actual 6043.
    //   Ceiling 6080 leaves ~37 headroom.
    // v0.4.x backlog Task 4 (2026-06-11): extracted the inline ws upgrade
    //   handler from server.ts into a createWsUpgradeHandler factory in
    //   runtime/ws-upgrade.ts so `vura dev` (vite + standalone) can share it.
    //   The moved body is LOC-neutral; the +129 is the factory's options
    //   interface/JSDoc, the createNoServerWebSocketServer helper, and the
    //   one-time unparseable-allowlist-entry warning → actual 6172.
    //   Ceiling 6210 leaves ~38 headroom.
    // Task 4 quality pass (2026-06-12): ws-upgrade.ts hardening — WsRegistryLike
    //   /RawWsSocket types replacing `any`, loadModule-failure → 500 reject,
    //   explicit error for unresolvable WebSocketServer → actual 6208.
    // v0.4.x backlog Task 2 (2026-06-12, integrated after the Task 4 quality
    //   pass): wire VuraCacheConfig from vura.config into the generated server
    //   entry — build.ts cache block now emits store/dir/maxEntries/cdn-id
    //   literals, env-only secrets, redis build error, secret-literal warning
    //   (+~33; Task 2 measured 6205 against its pre-quality-pass base) and
    //   Task 5 (same day) replaced the hybrid warning in build.ts with a
    //   narrowed param-only version (+9) → combined actual 6250.
    //   Ceiling 6280 leaves ~30 headroom.
    // Client boot error overlay (2026-07-03): generateClientPageEntry in
    //   static-render.ts now wraps mount/hydrate in a try/catch that renders a
    //   readable error panel instead of leaving #app blank on a render throw
    //   (dev shows message+stack, prod stays generic). +~38 → actual ~6315.
    //   Ceiling 6320 leaves ~5 headroom.
    // Cache-tag emission hardening (2026-07-04): new runtime/cache-tags.ts
    //   (buildVuraCacheTagHeader — sanitise/cap/dedupe, mostly JSDoc rationale)
    //   + the pages.ts wrapper now sanitises authoritatively instead of passing
    //   raw tags through → actual 6415. Ceiling 6450 leaves ~35 headroom.
    // Vura Tasks Phase 1 (2026-07-10): typed task input schemas
    //   (validateTaskInput in validation.ts), per-attempt metadata + run
    //   envelope (TaskAttempt/TaskRunEnvelope/buildTaskEnvelope + attemptRecords
    //   in runtime/tasks.ts, input validation in runTaskOnce + server.ts POST
    //   /__tasks path), and the new enqueue() client (enqueue.ts — platform HTTP
    //   broker + local /__tasks fallback, mostly JSDoc). +~386 → actual 6801.
    //   Ceiling 6850 leaves ~49 headroom.
    // Vura Tasks Phase 2 (2026-07-10): durable-execution `step` API. New
    //   runtime/steps.ts (SuspendSignal, Waitpoint types, createTaskStep factory
    //   — run/enqueue/waitForTask/sleep/sleepUntil/waitForToken with memoization,
    //   suspend, and local-dev fallbacks; ~half JSDoc) + wiring into
    //   runtime/tasks.ts (RunTaskOnceOptions, suspended status, step ctx,
    //   TaskAdminJob fields) + dispatch-v2 parsing & a local child dispatcher in
    //   runtime/server.ts. +~499 → actual 7300. Ceiling 7350 leaves ~50 headroom.
    // Task-entry unification (2026-07-11): the generated serverless task entry
    //   now delegates to runTaskOnce instead of hand-rolling a third executor
    //   (prod bug: step-using tasks crashed on WfP; schemas/retries never ran
    //   serverless). generateTaskEntry template grew (header protocol + envelope
    //   + docs) + bundleTaskEntry helper in build.ts, envelope `error` field in
    //   runtime/tasks.ts. +~101 → actual 7401. Ceiling 7450 leaves ~49 headroom.
    // What 0.13 upgrade (2026-08-25): jsx-runtime.ts stopped hand-rolling a
    //   vnode and now re-exports What's runtime (the hand-rolled one emitted
    //   `type` where What reads `tag`, so every hybrid page server-rendered
    //   `<undefined>`); the replacement is mostly the comment explaining that.
    //   Plus `absWorkingDir: projectRoot` on the three esbuild calls in build.ts
    //   so a programmatic buildProject() no longer resolves against the caller's
    //   cwd. +~61 → actual 7462. Ceiling 7500 leaves ~38 headroom.
    // RFC 0001 loaders (2026-08-25): server-side data fetching for pages. New
    //   runtime/loader.ts (LoaderContext, notFound/redirect control-flow errors
    //   with structural type guards, useLoaderData over What's tree-scoped
    //   context, parallel runLoaderChain, payload serialize/read — over half
    //   JSDoc) plus the loader phase and redirect channel in runtime/pages.ts,
    //   build-time loaders in static-render.ts, and `loader` detection in
    //   manifest.ts. +~459 → actual 7921. Ceiling 7970 leaves ~49 headroom.
    // Loaders in built apps (2026-08-25): the 0.6.0 loader worked only when
    //   imported from source. New runtime-shim.ts holds the one
    //   `@celsian/vura-core` runtime allowlist that core and both adapters had
    //   been maintaining as three copies (the copy that made the feature
    //   unbuildable) plus the browser-resolve plugin; new client.ts is the
    //   browser-safe export surface a client or hybrid page bundles against;
    //   the loader context moved onto globalThis so separately bundled page
    //   and layout copies share it. Mostly the comments explaining each
    //   failure. +~187 → actual 8108. Ceiling 8160 leaves ~52 headroom.
    // Middleware (2026-08-25): `src/middleware.ts`, one function that runs
    //   before a request reaches anything. New runtime/middleware.ts (context,
    //   cookie parsing, matcher compilation, the runner) plus discovery in
    //   manifest.ts, bundling in build.ts, and dispatch in runtime/server.ts.
    //   Roughly half of the new file is the doc comment explaining the contract
    //   and the Celsian fast-response header trap. +~412 → actual 8520.
    //   Ceiling 8580 leaves ~60 headroom.
    // Server actions (2026-08-25): `src/actions/`, called from the browser by
    //   importing it. New runtime/actions.ts (globalThis-keyed registry,
    //   same-origin and double-submit CSRF gates, dispatch) and
    //   actions-build.ts (id derivation, the generated client stub, and the
    //   esbuild plugin that answers onResolve so an action file is never opened
    //   for a browser bundle) plus discovery in manifest.ts, bundling and entry
    //   codegen in build.ts, registration in runtime/server.ts and the endpoint
    //   in runtime/api-app.ts. The two new files are close to half comment: the
    //   registry, the id scheme and the stub boundary each exist because of a
    //   specific failure that is cheaper to explain than to rediscover.
    //   +~870 → actual 9390. Ceiling 9450 leaves ~60 headroom.
    // Streaming SSR (2026-08-25): `export const page = { streaming: true }`
    //   sends the shell before the body is rendered. No new file. static-render
    //   splits into a `documentShell()` the buffered wrapper composes, so the
    //   two documents cannot drift; runtime/pages.ts grows `prepareRender()`
    //   (shared by both renders, for the same reason), `isStreamingPage()`, and
    //   `createVuraStreamRoute()`. The stream route is mostly the reasoning for
    //   its own shape: why the loader chain is settled before the first byte
    //   (status is spent after it), why a lost reader is a disconnect and not a
    //   failure, and why the transfer encoding is left to the host.
    //   +~241 → actual 9631. Ceiling 9700 leaves ~69 headroom.
    // Celsian 0.6 alignment (2026-08-25): Vura now decides the HTTP status of
    //   its own errors instead of relying on the host framework to infer one.
    //   0.6 stopped honouring a bare `error.statusCode` (a driver error must
    //   not pick its own status), which flattened every `throw notFound()` from
    //   an API route to a 500. errors.ts gains a `Symbol.for` brand and
    //   `isHttpError()` — a brand rather than `instanceof`, because each server
    //   bundle inlines its own copy of core — and api-app.ts registers a
    //   trailing onError hook that answers with the error's own status. Most of
    //   the addition is the comment recording why a structural check would
    //   re-open the hole Celsian just closed, and the same brand gate in the
    //   generated serverless entry, which had the identical hole. +~76 →
    //   actual 9707. Ceiling 9760 leaves ~53 headroom.
    // Action-import boundary + shim allowlist (2026-08-28): actions-build.ts
    //   learns TypeScript's `.js` → `.ts` remap, which esbuild applies and this
    //   resolver did not, so `import { x } from '../actions/y.js'`, the only
    //   spelling the scaffold's own `moduleResolution: "Node16"` accepts, fell
    //   through to esbuild and inlined the real action module, secrets and all,
    //   into the browser bundle. It also stops failing open: a specifier aimed
    //   at src/actions/ that the resolver cannot place is now a build error, so
    //   the next gap is loud instead of silent. Most of the addition is those
    //   two reasons plus realpathOfDeepestExisting, which exists because the
    //   containment check needs both sides real-pathed and a missing file
    //   cannot be. runtime-shim.ts adds the eleven documented exports that were
    //   missing from its allowlist. +~122.
    // Runtime-split leftovers (2026-08-28): the last two module-level values
    //   that a bundle-per-route build makes one slot per bundle rather than one
    //   per process. errors.ts moves the global error handler onto globalThis
    //   under a registered symbol (reportError() from a route reached nothing);
    //   runtime/cache.ts drops its own init flag and asks what-framework's
    //   registry instead (a route-side revalidateTag logged "this is a no-op"
    //   over a purge that worked). api-app.ts additionally drives the project's
    //   onResponse hooks on the Celsian error path, which never reached them, so
    //   an access log omitted every failed request; that is the bulk of the
    //   addition, along with the shared serverless revalidate stubs in
    //   runtime-shim.ts that the Cloudflare adapter was missing entirely.
    //   +~156.
    // The two landed within hours of each other and each raised this ceiling on
    //   its own branch, so the number here is measured against both rather than
    //   inherited from either. Actual 9985, ceiling 10050.
    // 0.8.0 audit close-out (2026-08-28), on top of the two above:
    //   runtime/loader.ts gains findUnserializable (+109). The guard only ever
    //   caught the circular half of what its own message promised, because
    //   JSON.stringify silently drops a function and silently flattens a class
    //   instance, so a page returning one served a 200 whose payload had lost
    //   the key the server rendered from. build.ts gains pruneStaleOutputs and
    //   the keep-sets the emitters feed it (+102), because nothing removed the
    //   artifacts of a deleted route and `dist` accreted dead code across
    //   builds; the comment there records why it sweeps after the writes rather
    //   than wiping first. logger.ts drops its node:crypto import for
    //   crypto.randomUUID and guards `process` (+59), which is what made
    //   getLogger buildable in a Worker at all, and runtime-shim.ts moves it to
    //   the group both adapters bundle (+21). +~291.
    // THREE branches now, not two. Each measured its own ceiling against a base
    //   the others had already moved, so every one of those numbers is stale on
    //   main. Measured after the rebase: actual 10241, ceiling 10300.
    // Global hooks on the serverless adapters (2026-08-28): src/api/_hooks.ts
    //   reached neither dist/cloudflare/ nor dist/lambda/, so an app-wide
    //   authorization check written there was silently absent on both targets
    //   while the same build's dist/functions/ output enforced it. The wiring
    //   lives entirely in the two adapters and reuses the GLOBAL_HOOKS_FILENAMES
    //   this file's package already exports, so core/src is untouched: measured
    //   after the change, actual 10241 — unchanged — and the ceiling stays
    //   10300. Recorded rather than skipped, because the last three entries
    //   were each written against a stale base and a "no change" that nobody
    //   measured is indistinguishable from one nobody checked.
    // Pages on the serverless adapters (2026-08-28): the Cloudflare and Lambda
    //   adapters read `manifest.api` and nothing else, so a build with pages
    //   emitted API-only artifacts, exited 0, printed the page table, and
    //   served 404 (Workers) or 403 (API Gateway) for every page. Three
    //   additions here, and they are here rather than in the adapters on
    //   purpose. New adapter-pages.ts holds the shared emission — the page
    //   module's generated wiring, its neutral bundle, and the prerendered-tree
    //   copy — because two adapters keeping their own copy of one list is
    //   exactly what made loaders unbuildable in 0.6.0 (see runtime-shim.ts).
    //   New document.ts is the page shell moved out of static-render.ts, whose
    //   `node:fs/promises` import at module scope made runtime/pages.ts
    //   impossible to bundle for a Worker at all; the move is LOC-neutral apart
    //   from the comment saying why. runtime-shim.ts gains nothing.
    //   Measured after the change: actual 10582, ceiling 10650 leaves ~68
    //   headroom.
    // Auth and the pure streaming helpers on the serverless adapters
    //   (2026-08-28): cookieSession, getMimeType and parseRangeHeader could not
    //   be built for Cloudflare or Lambda, which took the whole documented auth
    //   story with them. The cost is one new file and one small one.
    //   signed-cookie.ts (+367) is a synchronous HMAC-SHA-256, base64url and a
    //   cookie serialiser, written out because auth.ts had to stop importing
    //   node:crypto AND @celsian/core, whose package root is a Node HTTP
    //   server. It is the largest single addition this file has recorded and it
    //   is deliberate: Web Crypto could not be the answer the way
    //   crypto.randomUUID was for the logger, because the commit seam is a
    //   Proxy trap and crypto.subtle.sign is async, so the alternative was
    //   making cookieSession async for every Node user too. Roughly a third of
    //   the file is the comment arguing that, and the rest is arithmetic held
    //   to node:crypto by test/signed-cookie.test.ts. streaming-headers.ts
    //   (+140) is the two exports that never needed node:fs, moved out with the
    //   MIME table and a hand-written extname; streaming.ts re-exports them, so
    //   the net there is +~46. auth-jwt.ts (+29) is one re-export line and the
    //   reason it is not in auth.ts. The rest is the three generated entries
    //   growing a reply.headers record and the comment for it, in build.ts.
    //   Measured after the change: actual 10773, ceiling 10830.
    // Both entries above were written on branches that measured against 10241,
    //   before the other landed, so neither ceiling they name survives the
    //   rebase. Re-measured with both in the tree: 11114, which is 10582 from
    //   pages plus the 532 auth/streaming added, so nothing double-counts.
    // @noble/hashes replaces the hand-written hash (2026-08-28): the FIPS 180-4
    //   arithmetic added by the entry above is gone from signed-cookie.ts, and
    //   the module's surface is unchanged — sha256 and hmacSha256 are now
    //   three-line wrappers, so test/signed-cookie.test.ts holds the library to
    //   node:crypto over exactly the vectors it held the arithmetic to, and
    //   passed unedited. −97 lines of arithmetic against +35 of rationale for
    //   taking a dependency in the auth path, so the net is −62 and not the
    //   −330 the previous entry's size implies: two thirds of that file was
    //   always base64url, the cookie serialiser and the argument for being
    //   synchronous, and none of that moved.
    //   Recorded with the caveat, because the number went the other way where
    //   it is paid: the emitted Cloudflare worker's hooks.js grew 14,511 →
    //   23,586 bytes (4,977 → 7,530 gzipped) and Lambda writes that file into
    //   every function directory. Deleting hand-written crypto does not delete
    //   the round function from the bundle, it changes whose round function it
    //   is. This file measures source, which is the side that got smaller.
    //   Measured on the rebased branch, with pages, auth and the library swap
    //   all in the tree: actual 11052 (11114 − 62). Ceiling 11110 leaves ~58
    //   headroom.
    // Compressed static assets (2026-12-06): precompress.ts (+93) writes the
    //   brotli and gzip copies at build time; server.ts (+71) picks one by
    //   Accept-Encoding, holds each copy to the same symlink guard as its file,
    //   ignores a copy older than its file, and marks content-hashed client
    //   bundles immutable; config.ts and index.ts (+7) are the `build` options
    //   and the export. Batching the esbuild calls in build.ts on the same
    //   branch was net -12. Measured: actual 11267, ceiling 11330.
    // Route ranking and shared browser chunks (2026-12-06): match.ts (+41)
    //   ranks routes the way what-router does, so `vura dev` picks the page
    //   production picks. document.ts (+11) writes a modulepreload link per
    //   shared chunk, static-render.ts (+3) passes them through, server.ts (+5)
    //   also treats esbuild's 8-character hash as a content hash, and config.ts
    //   (+7) documents `build.splitting`. Measured: actual 11336, ceiling 11400.
    // Client page layout loaders (2026-12-06): static-render.ts (+93) runs the
    //   layout loaders of a client page at build time and serializes them for
    //   the browser entry (`clientLayoutPayload`, shared with both dev
    //   servers), reads from source whether a layout has a loader so others
    //   are never imported, and moves the build-time notFound()/redirect()
    //   error into one helper the static path also uses. Measured: actual
    //   11360, ceiling 11420.
    // Both together on candidate/vura-round2 (2026-12-06): measured actual
    //   11420, ceiling 11480.
    // Default security headers (2026-12-06): security-headers.ts (+141) holds
    //   the defaults, the vura.config `security` check and merge, and the one
    //   implementation every server applies (Node response, Web Response, and
    //   the source the self-contained generated entries inline). build.ts
    //   (+19) threads it into the server, function and task entries,
    //   adapter-pages.ts (+26) writes Cloudflare's `_headers`, and server.ts,
    //   config.ts and index.ts (+40) wire, document and export it. Measured:
    //   actual 11680, ceiling 11740.
    // Static lookup cost (2026-12-06): server.ts (+108) resolves the static
    //   dirs once at start, stats a candidate before the realpath walk, and
    //   caches each file's precompressed copies per file version (bounded),
    //   re-checking a copy with open+fstat instead of realpath+stat. Measured:
    //   actual 11788, ceiling 11850.
    // Encoding by q-value (2026-12-06): server.ts (+6) keeps each accepted
    //   encoding's q-value and sends the highest among the copies that exist.
    //   Measured: actual 11794, ceiling 11850 (unchanged).
    // public/ caching (2026-12-06): +82. server.ts sends a weak ETag and
    //   Last-Modified on static files, answers If-None-Match and
    //   If-Modified-Since with a 304, and takes public/'s Cache-Control from
    //   `static.publicCacheControl`; config.ts defines and checks that key,
    //   build.ts and index.ts thread and export it. Measured: actual 11876,
    //   ceiling 11950.
    // Reported errors (2026-12-06): +37. hooks.ts holds the onResponse runner
    //   the generated entries inline, build.ts reads hooks by name, and
    //   errors.ts, streaming.ts, hot.ts, steps.ts, server.ts and manifest.ts
    //   log or rethrow what they used to drop. Measured: actual 11913, ceiling
    //   11950 (unchanged).
    // Access log (2026-12-06): +42. server.ts reads `accessLog` or
    //   VURA_ACCESS_LOG once at start and writes one getLogger() line per
    //   request on the response's close, without the query string, keeping a
    //   plain client x-request-id. Measured: actual 11955, ceiling 12010.
    // Verified sessions for pages (2026-12-06): +88. auth.ts adds
    //   readSession; signed-cookie.ts holds the one session verify path
    //   (verifySessionCookie, copySessionData) and the header reader both
    //   cookieSession and readSession use. Measured: actual 12001, ceiling
    //   12050.
    //   The same branch moves the generated entries' validateRequest into
    //   core as VALIDATE_REQUEST_SOURCE (+47 here, the same lines leave
    //   build.ts and both adapters).
    // candidate/vura-round3 (2026-12-06): the access log and verified sessions
    //   together, and one validation body (+11). Measured: actual 12101,
    //   ceiling 12150.
    // Target parity (2026-12-06): +24 over the candidate's 12125. match.ts
    //   holds ROUTE_PARAMS_SOURCE, which the function entry and the Cloudflare
    //   Worker interpolate (the Worker's own copy is gone); task-route.ts holds
    //   readTaskDispatch and runtime/tasks.ts the one timing-safe
    //   isTaskAdminRequestAuthorized, both copied before in `vura dev` and the
    //   Vite plugin; index.ts's second GLOBAL_HOOKS_FILENAMES list is gone.
    //   Measured: actual 12149, ceiling 12150 (unchanged).
    // Last duplicates (2026-12-06): +87. hooks.ts holds RUN_API_REQUEST_SOURCE
    //   (reply shim, hooks, validation, handler, onError, onResponse) and
    //   HEADER_ACCESSORS_SOURCE (+84, index.ts +2). The same pipeline leaves
    //   build.ts's function entry (-57) and both adapters (Cloudflare -68,
    //   Lambda -65, outside this count), which each held a copy, and the
    //   header accessors leave both adapters. runtime/pages.ts holds
    //   NOT_FOUND_HTML (+3), which replaces its own two copies and one in each
    //   adapter. Measured: actual 12181.
    //   runtime/tasks.ts holds createLocalChildDispatch (+25, index.ts +1),
    //   the step.waitForTask child dispatcher the Node server (-19 here) and
    //   `vura dev` each wrote out, and the Vite plugin lacked. Measured: actual
    //   12188.
    //   adapter-pages.ts holds adapterCorePackageDir and
    //   serverlessRuntimeShimPlugin (+46, index.ts +2), which the Lambda and
    //   Cloudflare adapters each wrote out with their own coreModuleExt (-46
    //   in each adapter, outside this count). Measured: actual 12236, ceiling
    //   12237.
    // Scheduled task parity (2026-12-06): +26 to separate the portable runner
    //   from Node task administration, bundle it for the adapters and share
    //   retry backoff with the Lambda invocation budget. Actual 12262.
    // ISR memory capacity (2026-12-06): +22 for the What ISR option name
    // and one capacity check shared by the CLI, build and runtime.
    // Measured: 12284.
    // Precompression Brotli window cap (2026-12-08): +11 in precompress.ts for
    // adaptive BROTLI_PARAM_LGWIN capped at 16 (64 KiB) and deduped mkdir to
    // eliminate the 32 MiB/encoder memory spike on starter and large builds.
    // Measured: 12295.
    // Build parallelization and pipelining (2026-12-08): +95 across manifest.ts
    // (single-pass pages+layouts walk, bounded parallel reads, O(1) layout map),
    // static-render.ts (bounded module preload and async HTML writes), and
    // build.ts (parallel function/task directory setup and beforeAdapter hook).
    // Measured: 12390.
    // Incremental build cache (2026-12-08): +362 across new build-cache.ts
    // (content-addressed SHA-256 metafile verification, CoW reflink restore,
    // precompression hash cache), encoder-slot semaphore in precompress.ts,
    // and stage wiring in build.ts and build-api.ts.
    // Measured: 12752.
    // Cache stat fast-path and pure precompress top-level (2026-12-08): +3
    // in build-cache.ts (stat size/mtimeNs/ino for node_modules inputs) and
    // precompress.ts (move promisify inside precompressStaticAssets so server
    // bundles tree-shake unused node:crypto/zlib/fs imports).
    // Measured: 12755.
    // Page lang and dir (ENG-4915, 2026-12-07, merged from origin/main #216):
    //   document.ts (+20) takes `lang` and `dir`, escapes lang and writes dir
    //   only for ltr, rtl or auto; pages.ts and static-render.ts pass them
    //   through (+6). Measured: 12777. Ceiling 12785.
    // PR #218 hardening and cache invalidation (2026-12-08): +57 across
    //   runtime/server.ts (+3) and streaming.ts (+5) for bounded file streams
    //   and 0-byte responses, build-cache.ts (+28) for tsconfig/lockfile meta
    //   and project file-tree fingerprinting plus atomic cache restore,
    //   match.ts (+13) for RFC 9112 absolute-form and OPTIONS * targets,
    //   precompress.ts (+7) for atomic sibling temp-file rename, and
    //   enqueue.ts (+1) / runtime/tasks.ts for VURA_TASK_SECRET fallback.
    //   Measured: 12834. Ceiling 12845 (11 lines headroom).
    // Vura 0.11.0 compatibility with @celsian/core 0.8.0 and what-framework 0.16.0 (2026-12-08):
    //   auth.ts (+8) for header proxy Reflect.set target compatibility with Reply.header,
    //   runtime/api-app.ts (+26) for 400 validation and MALFORMED_URI cross-target parity,
    //   runtime/cache.ts (+2) for what-framework 0.16.0 revalidate return/handler types,
    //   cookie-header.ts (+1) for RFC 6265 first-wins cookie parsing.
    //   Measured: 12871. Ceiling 12885 (14 lines headroom).
    // Server pages, server actions and middleware as Worker functions
    //   (plan/ssr-workers, 2026-12-09): new function-build.ts (+635: the
    //   generated vura_pages, vura_actions and vura_middleware entries, the
    //   API functions' middleware.js, the actions body limit, the Node
    //   built-ins workerd provides, the per-page fallback, the API
    //   functions' 503 when the middleware cannot load, one warning,
    //   the cache stage, and the comments on the one-pages-Worker tradeoff),
    //   new code-generation.ts (the syntax-tree pass that finds eval, Function
    //   and WebAssembly a request can reach, and the file each came from, and
    //   the middleware's literal matcher, read from its syntax tree),
    //   adapter-pages.ts (+59: a neutral
    //   bundler that takes several entries, virtual modules, external
    //   built-ins and a check-only mode), runtime/middleware.ts (+73:
    //   respondWithMiddleware, middlewareDecision and internalErrorResponse),
    //   build.ts (+33: wiring, build.workerFunctions and the functions table)
    //   and config.ts (+7). Measured: 13965, then 13959 once the matcher
    //   came from the syntax tree. Ceiling 13981 (22 lines headroom).
    // Node built-ins and Workers builds a dependency needs (2026-12-09):
    //   +134. pg failed the build on require('dns'), then the Worker at
    //   startup (an ES module Worker has no `require`), then `new
    //   pg.Client()` (pg-cloudflare without the `workerd` condition), and the
    //   Node server at boot ("Dynamic require of dns"). New node-builtins.ts
    //   holds the fixed built-in lists (workerd's, moved from
    //   function-build.ts, and Node's), the Workers export conditions, the
    //   `require` banner for Node ESM bundles, and workerNodeBuiltinsPlugin:
    //   what workerd provides stays an import, a require() of it loads a
    //   small CommonJS module importing it, and a built-in workerd lacks
    //   fails the bundle with a clear message or, where the build cannot
    //   leave one module out, throws it when the Worker starts. build.ts uses
    //   it for the API, hooks and task bundles, drops their `process` shim
    //   (it clashed with an import of node:process) and warns once for what
    //   workerd lacks. adapter-pages.ts takes `worker` for the
    //   functions-table bundles. Measured: 14093. Ceiling 14115 (22 lines
    //   headroom).
    // Placing off Workers what needs a built-in workerd lacks (2026-12-09):
    //   +132. A Worker that throws at its top level is rejected at upload, so
    //   build.ts now reads each Worker bundle's metafile for what workerd
    //   lacks, caches that list with the functions stage (a cached build warns
    //   too), and placeOffWorkers moves such an API route to kind 'hot' and a
    //   task to compute.class 'dedicated', all API routes when the hooks file
    //   needs one, leaves their function directories out and warns once.
    //   node-builtins.ts: nodeBuiltinsPlugin keeps the two built-ins esbuild's
    //   Node list lacks external by exact name (`external: ['punycode']` also
    //   caught tr46's require('punycode/')), and WORKER_MAIN_FIELDS. Worker
    //   bundles drop their externals, ws among them. Measured: 14225. Ceiling
    //   14250 (25 lines headroom).
    // Placing off Workers only where dist/functions deploys (2026-12-09):
    //   +26. placeOffWorkers takes the adapter's name: with no adapter or the
    //   Vura adapter it moves the routes as above; under another (Lambda
    //   bundles each route from source and skips a hot one) the manifest
    //   stays and the warning says the Worker functions throw. build() awaits
    //   the functions-stage cache save before pruning skipped folders.
    //   Measured: 14251. Ceiling 14275 (24 lines headroom).
    // One list of server actions, and nothing else of src/actions/ for a page
    //   (2026-12-23): +361, 52 of them for the scan, which now reads typed
    //   constants, export lists and plain literals (actions-scan.ts). A page
    //   used to get a stub for every file of the folder, also for one whose
    //   names no endpoint answers, and `undefined` for what an index file
    //   passes on. actions-build.ts now writes stubs for what scanActions
    //   lists, passes on the actions of other files (readExports, valuesOf),
    //   and stops the build at anything else a page uses (serverOnlyUses), at a
    //   copy, and at a link that gives one file two roles (goesThrough).
    //   Measured: 14579. Ceiling 14603 (24 lines headroom).
    // __dirname and __filename in Node bundles (2026-12-28): +10, the two
    //   lines NODE_REQUIRE_BANNER gained for Prisma's client and why they are
    //   on globalThis. Measured: 14607. Ceiling 14631 (24 lines headroom).
    // Prisma's client off Workers (2026-12-28): +12, a pattern and one helper
    //   for both reasons a module cannot go into a Worker. Measured: 14619.
    //   Ceiling unchanged (12 lines headroom).
    // Prisma's query engine beside the server bundle (2026-12-28): +27, find
    //   the generated client among the bundle's inputs, copy its engine.
    //   Measured: 14646. Ceiling 14670 (24 lines headroom).
    // Prisma by what a client imports, not by its name (2026-12-28): +13, so a
    //   client for Accelerate stays in a Worker, one with an output folder of its
    //   own leaves it, and prisma-client gets its engine. Measured: 14659.
    //   Ceiling unchanged (11 lines headroom).
    // __dirname only as Prisma's runtime loads (2026-12-28): +4, so other code
    //   keeps a missing __dirname. Measured: 14663. Ceiling unchanged (7 lines headroom).
    // What needs Node, by the file an import ends at (2026-12-28): +10, so a
    //   route that works in a Worker stays there, whatever its import is called.
    //   Measured: 14673. Ceiling 14697 (24 lines headroom).
    // What nothing uses of Prisma stays in a Worker, and its .env (2026-12-28):
    //   +15. The stand-in keeps the file's sideEffects, and pages, actions and
    //   middleware are judged by what their bundle holds. Measured: 14688.
    //   Ceiling unchanged (9 lines headroom).
    // No .env of another folder for Prisma's client (2026-12-28): +1, a line of
    //   JSDoc. Measured: 14689. Ceiling unchanged (8 lines headroom).
    expect(locOf(join(__dirname, '..', 'src'))).toBeLessThan(14697);

  });
});
