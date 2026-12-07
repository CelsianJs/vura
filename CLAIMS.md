# Marketing Claims Register

Every public claim about Vura, with how it is verified. Rule: a claim ships
only with a row here; a row needs a command someone else can run, or it's cut.
"Faster than X" without a reproducible benchmark is banned outright.

| # | Claim | Where it appears | Verification | Status |
|---|---|---|---|---|
| 1 | "MIT, forever — no relicensing" | README.md, GOVERNANCE.md | `cat LICENSE` — MIT header; `grep -L '"license": "MIT"' packages/*/package.json` must return empty | verified |
| 2 | "Self-host guides are exercised in CI" | docs-site `/self-host` index | `.github/workflows/selfhost.yml` defines seven jobs: shared packed scaffold, Node, Docker, Fly, Railway, Cloudflare/workerd, and Lambda/SAM. Railway has an independent job exercising its own guide blocks. Provider-side resource provisioning is not established by local emulators. | verified workflow wiring; final release requires green target jobs |
| 3 | "Ordinary Node capabilities run without platform credentials" | GOVERNANCE.md, README.md, docs index | `pnpm test:selfhost-audit` — `no-platform-gating.test.ts` asserts static/server pages, APIs, WebSockets, cache invalidation, tasks, and cron in a built Node app. This does not establish parity for every target or restart-durable tasks. `runtime/steps.ts` uses in-process waits without the managed broker. | qualified — durable standalone execution remains a portability gap |
| 4 | "Static pages ship zero framework JavaScript" | README.md (`static` pages section), docs-site scaffold copy | `pnpm test:selfhost-audit` — `tests/self-host-audit/static-output.test.ts` (S1) builds a real project and asserts a static page references no `_then/` bundle and carries no executable `<script>`. The one script tag a static page may carry is the loader payload, `type="application/json"`, which the browser parses as data and never executes. The suite also asserts client and hybrid pages DO ship a bundle, so the check cannot pass by the bundles disappearing, and that the page still has content, so it cannot pass by rendering nothing. | verified (CI assertion wired 2026-08-25; was `planned` since 2026-06-11) |
| 5 | "`revalidateTag` / cache invalidation works self-hosted" | GOVERNANCE.md | Scope to projects where a CDN adapter is configured; "global/CDN purge" wording only appears where CDN adapter docs exist | qualified — "global/CDN purge" wording only where a CDN adapter is configured |
| 6 | "Hot routes: no timeout, in-memory state, websockets" | docs-site `/ladder/4-hot` | `packages/core/test/hot-routes.test.ts` (15 tests as of de932e2 — was 12 when this row was written; all 15 pass, re-run 2026-06-11); "no timeout" = no framework-imposed limit; host/platform limits still apply (4-hot page documents `kill_timeout` etc.) | verified at code level (count corrected 12→15) |
| 7 | "One-line change to promote a route to hot" (kind='hot') | (future landing) | Literally one export-field change; rung-4 docs page will show the actual diff | verified |
| 8 | "Built on What Framework + CelsianJS" | README.md | Read `packages/core/package.json` for dependency ranges; runtime composition lives in `packages/core/src/`. Vura 0.8.3 requires independently published What `^0.13.8` and Celsian `^0.6.3`. What publication passed in [workflow 34076453796](https://github.com/CelsianJs/what-framework/actions/runs/34076453796); Celsian registry recovery passed in [workflow 34078378075](https://github.com/CelsianJs/celsian/actions/runs/34078378075). All nine Vura 0.8.3 packages passed [registry verification](https://depot.dev/orgs/wbjkqlz33v/workflows/5fd1l901qr?repo=CelsianJs%2Fvura). Vura 0.9.0 raises the floors to What `^0.13.11` and Celsian `^0.6.6` (re-read from `packages/core/package.json` and the scaffold's generated `package.json` on 2026-10-13); both versions resolve on npm. | 0.8.3 publication verified; 0.9.0 floors verified 2026-10-13, publication evidence in the 0.9.0 sign-off |
| 9 | "12 KB runtime" (What Framework) | `sites/landing/index.html` (now redirected) | This number belongs to the What Framework project, not Vura. **Not verified within this repo.** Must not appear in Vura-owned pages until confirmed by a reproducible measurement in the what-framework repo. | removed from sites/landing (redirect); **banned from Vura-owned copy until externally sourced** |
| 10 | "Static pages ship zero JavaScript" (in landing code example comment) | `sites/landing/index.html` (now redirected) | Same as row 4 — code comment in a demo snippet, inherently illustrative. Landing page replaced with redirect; if reused in future docs, must link to the CI assertion. | removed from sites/landing (redirect) |
| 11 | "Fast by default" (signal reactivity) | `sites/landing/index.html` (now redirected) | Vague superlative with no benchmark. **Banned outright** from Vura-controlled copy unless replaced with a reproducible benchmark number. | removed from sites/landing (redirect) |
| 12 | "Up and running in minutes" | `sites/landing/index.html` (now redirected) | Qualitative. Acceptable as marketing copy only if the quick-start scaffold actually completes without error — gated on v0.4.0 publish + smoke test. | removed from sites/landing (redirect) |
| 13 | Version numbers (What Framework v0.8, CelsianJS v0.3, Vura v0.1) in ecosystem cards | `sites/landing/index.html` (now redirected) | Were stale at time of redirect (What FW is 0.11.1, Celsian 0.5.2, Vura 0.4.0 on this branch). All removed with the redirect. Future landing must pull version from package.json at build time. | removed from sites/landing (redirect) |
| 14 | Canonical domain | `sites/landing/index.html`, all docs links | Canonical framework domain is **vura.io** (decided 2026-06-11; vura.app is parked and reserved). `vura.dev` is an unrelated third-party product (Postgres proxy) — never link to it. Old landing replaced with a redirect to `https://github.com/CelsianJs/vura` until the docs site takes over the vura.io deploy (A3 Task 11). | decided — vura.io |
| 15 | "Full-Stack TypeScript Framework" (title/og:title) | `sites/landing/index.html` (now redirected) | Pre-wedge positioning; Vura's current wedge is "outgrew serverless / hot routes". Removed with the redirect. | removed from sites/landing (redirect) |
| 16 | Package tarball sizes (see the October 8 source-candidate ledger below) | `scripts/package-size-limits.json` | `pnpm run package:size`. Tracked ceilings as of 2026-08-29: core 219,000, compiler 15,000, CLI 58,000, create-vura 10,000, Cloudflare adapter 20,000, Lambda adapter 24,500, managed Vura adapter 15,000, Vite plugin 16,000 bytes. Measured on `fix/adapter-auth-helpers` rebased onto b0d9f5c: core 216,236, compiler 14,516, CLI 56,876, create-vura 8,910, Cloudflare 19,041, Lambda 23,565, Vura adapter 14,469, Vite plugin 14,382 bytes. Node 20.18.0 and Node 22.13.1 produce byte-identical tarballs, so a number here is reproducible rather than toolchain-specific. These are **ceiling limits**, not marketing numbers; do not quote them as "tiny" or "lightweight" without a real comparative baseline. | verified as limits (three raised 2026-08-29, and the raise is mostly paying for growth that was already on main. Measured at four points with the same command: 0.8.0 `4fc9eae`, then `92dffe0` after the four 0.8.0 audit close-out branches, then `b0d9f5c` after pages on the serverless adapters (#124), then this branch. Core 181,278 to 192,457 to 201,371 to 216,236; Cloudflare 11,737 to 15,081 to 18,701 to 19,041; Lambda 14,517 to 17,177 to 23,234 to 23,565. All three were already over their old ceilings on `b0d9f5c` before this branch existed: core by 17,371, Cloudflare by 3,701, Lambda by 5,234. This branch adds 14,865 to core (three new modules: `signed-cookie.ts`, `streaming-headers.ts`, `auth-jwt.ts`, and the emitted `reply.headers` record), 340 to Cloudflare and 331 to Lambda. Taking `@noble/hashes` in place of the hand-written SHA-256 made the published core tarball 1,570 bytes *smaller* (217,806 to 216,236); it is the emitted worker bundle, not the package, that the library costs. The new ceilings sit just above the measurement (core +2,764, the same 1.3 to 1.5% margin 184,000 left over 181,278; Cloudflare +959; Lambda +935) rather than at a comfortable round distance, so the next real growth still has to argue for itself. Raised 2026-12-06 on improve/vura-builds-and-uptake for batching the build esbuild calls (one call per bundle kind; the per-kind helpers, the virtual client-entry plugin and the comments that explain both): core 218,564 to 219,310 and CLI 60,123 to 60,913 on Node 22.23.5, both measured at 1c836e7 and at the batching commit. Core 222,200 and CLI 61,700 keep the 1.3% margin.. Raised again on the same branch for resolving What production builds in browser bundles (the production-export lookup and its comments): CLI 61,299 to 61,913, measured at the commits before and after it. CLI 62,800 keeps the 1.3% margin.. Raised again on the same branch for compressed static assets (precompress.ts and the Accept-Encoding negotiation in runtime/server.ts): core 219,389 to 223,656, measured at the commits before and after it. Core 226,600 keeps the 1.3% margin. Raised again on the same branch for the incremental `vura dev` rebuild (dev-bundles.ts, the shared client-entries.ts, the per-file source snapshot and the incremental rescan in dev.ts): CLI 62,291 to 66,157 on Node 22.23.5, measured at 443ac98 and at the head that adds them (65,637 before the kept esbuild contexts). CLI 67,000 keeps the 1.3% margin. Raised again on the same branch for per-command help (`usage.ts`, the table every `vura <command> --help` and `vura --help` print): CLI 66,157 to 67,308 on Node 22.23.5, measured at 0b2882e and at the commit that adds it. CLI 68,200 keeps the 1.3% margin. Raised on the same branch for the AGENTS.md and CLAUDE.md that create-vura writes (agents.ts: the commands, layout, page modes, four compiled examples and the rules): create-vura 9,925 to 12,813 on Node 22.23.5, measured at ebad4a8 and at the commit that adds it. create-vura 13,000 keeps the 1.3% margin. Raised again on perf/vura-split-chunks for opt-in shared browser chunks (`build.splitting`: the split esbuild options and the metafile walk that maps entries to their chunks): CLI 67,727 to 68,739 on Node 22.23.5, measured at 686c45d and at the split commit. CLI 69,700 keeps the 1.3% margin. Raised on improve/vura-uptake, rebased onto improve/vura-builds-and-uptake at 686c45d, for client page layout loaders in vura build, vura dev and the Vite plugin, and api.bodyLimit in the config loader and both dev servers: Vite plugin 19,349 to 19,642 on Node 22.23.5, measured at 686c45d and at the rebased commit. Vite plugin 19,900 keeps the 1.3% margin. CLI 67,727 to 68,150, core 224,399 to 226,415 and create-vura 12,813 to 12,916 stay under 68,200, 226,600 and 13,000. Raised on candidate/vura-round2, which merges perf/vura-split-chunks and improve/vura-uptake: each stays under the core ceiling alone (226,415 on improve/vura-uptake), and the two together measure 226,987 on Node 22.23.5. Core 229,900 keeps the 1.3% margin. CLI 69,126 stays under 69,700. Raised on fix/vura-dev-atomic-save for watching each folder under src/ in `vura dev` outside macOS and Windows, so an editor's atomic save no longer stops later saves of that file from reloading (watchDirectories in standalone-reload.ts and its comment): CLI 69,125 to 69,760 on Node 22.23.5, measured at 074edcc and at the fix commit. CLI 70,700 keeps the 1.3% margin. The empty-file wait in the `vura dev` rescan on the same branch (emptiedFiles and the wait in dev.ts) takes the CLI from 69,760 to 70,196, under 70,700. Raised on fix/vura-r3-serving-defaults for default security headers, static lookup caching, q-value encoding choice, public/ revalidation and reported errors, measured on Node 22.23.5 at 466d128 and after each commit. Core 228,256 to 233,860 with the security headers (9e28121: security-headers.ts, the inlined header source and the Cloudflare _headers writer), 235,516 with the static lookup cache (4efa202), 235,688 with q-value choice (d35ec34), 237,727 with ETag, Last-Modified, 304 and static.publicCacheControl (c7dfb70), and 239,023 with the reported errors (3dbc18b: the inlined onResponse runner and the new log lines). Lambda 24,339 to 24,459 (headers), 24,639 (asset Cache-Control) and 24,669 (onResponse runner). Cloudflare 19,975 to 20,317 (headers) and 20,353 (onResponse runner). Vite plugin 19,642 to 19,932 (headers) and 19,959 (a comment). Core 242,200, Lambda 25,000, Cloudflare 20,700 and Vite plugin 20,300 keep the 1.3% margin. CLI 70,341 to 70,527 stays under 70,700, and the managed Vura adapter 14,500 to 14,749 stays under 15,000. The four raises sit in one commit after the five, so reverting any one of them alone still passes. On the same branch, the defaults on createWorkerHandler and createLambdaHandler take Cloudflare to 20,602 and Lambda to 24,909, and serving public/ in vura dev through core takes the CLI down to 70,263, all under the ceilings above. Raised on fix/vura-r3-session-quality for verified sessions in middleware and loaders, the merged cookie parser and the typed runtime, measured on Node 22.23.5 from a clean dist at 04c4a47 and after the commits: core 239,023 to 241,284 with readSession and the shared session verify path (7b90c49), 241,892 with typed cookieSession and validation, the dependency-free cookie-header.ts and the merged escapeHtml and MIME table (dca46e5), 241,248 after dropping the @ts-ignore shims and registering API routes through app.route (1fff1ed), and 242,268 with the `any` sweep (5850a22: the RawWsSocket, PageComponent, PageModuleConfig and StaticPageModule declarations). Core 245,500 keeps the 1.3% margin. The managed Vura adapter 14,749 to 14,954 (its API error narrowing) stays under 15,000; Cloudflare 20,601, Lambda 24,909, CLI 70,263 and the Vite plugin 19,959 are unchanged.) |
| 17 | "Native Rust compiler" / "native-speed alternative" | `packages/compiler-native/README.md` | Prototype only; package is private and unpublished. README correctly says "unpublished prototype — source-only until platform binaries are released." | qualified — do not surface externally until binaries ship |
| 18 | Managed deployment command and service access | README.md, adapter-vura README, deploy ladder, CLI reference | `packages/cli/src/commands/deploy.ts` implements authentication/project/build checks and adapter upload delegation; `packages/cli/test/deploy-command.test.ts` verifies this with a mocked upload adapter. Fresh browser inspection of `https://app.vura.io/signup` on 2026-09-06 shows private beta and a required access code. | qualified — CLI implemented; live admitted signup/deploy not verified by these tests |
| 19 | Test counts | Release evidence only | `pnpm test` and `pnpm test:selfhost-audit` report counts for the exact checked commit. Historical signoffs below are snapshots, not current counts. The 2026-09-06 focused claims audit ran 22 task-step/deploy-command tests; this is not a substitute for the final full-suite gate. | do not embed stale counts in public copy; recount at release |
| 20 | AI-native / MCP DevTools | `sites/landing/index.html` (now redirected) | Belongs to What Framework, not Vura core. Removed with redirect. Acceptable in future Vura copy only as "What Framework's MCP DevTools are accessible from Vura projects" with a link to what-framework docs. | removed from sites/landing (redirect) |
| 21 | "create-vura emits eleven files" | `docs-site/pages/ladder/0-create.md` | `node packages/create-vura/dist/index.js /tmp/verify-0create --no-install 2>&1 \| grep -c '+'` must return 11. **Changed 2026-10-13 (ENG-6739):** the default scaffold gained `README.md` and moved the hot WebSocket route and the task route behind `--hot` and `--tasks`, so it deploys on the free tier; `--hot --tasks` returns 13. **Corrected 2026-08-25:** the command returned 12 while the docs said eleven and its file tree omitted `src/styles.ts`. Both fixed. Running this row's own command also revealed that `create-vura` sanitized the whole argument as a package name, deleting the slashes, so it wrote `tmpverify-0create` into the current directory instead of `/tmp/verify-0create`. The argument is now a target path. | verified by execution 2026-08-25 |
| 22 | "Static pages: `dist/static/<page>/index.html`, zero JS shipped" | `docs-site/pages/ladder/1-static.md` | Same gate as row 4: `tests/self-host-audit/static-output.test.ts` (S1). | verified (CI assertion wired 2026-08-25; was `planned` since 2026-06-11) |
| 23 | "`revalidate` and `tags` are flat properties on the page config (not nested)" | `docs-site/pages/ladder/2-cache.md` | `packages/core/src/runtime/pages.ts` lines 93–103: `typeof p.config.revalidate === 'number'` and `p.config.tags` — both read from flat config, not from a nested `revalidate` object | verified — code-level |
| 24 | "`vura tasks run <name>` outputs JSON with status/result/attempts" | `docs-site/pages/ladder/5-tasks.md` | `packages/cli/src/commands/tasks.ts` line 102: `console.log(JSON.stringify(result, null, 2))` where result is `TaskRunResult` | verified — code-level |
| 25 | "Hot routes cannot run on Cloudflare Workers or AWS Lambda" | `docs-site/pages/ladder/6-deploy.md` | `packages/adapter-cloudflare/src/index.ts` line 496 (was 498; drifted): `manifest.api.filter(r => r.kind === 'serverless')` — only serverless routes are bundled; hot routes trigger an explicit build warning pointing at /self-host/ | verified — code-level |
| 26 | "Task cron on Cloudflare Workers uses the `scheduled` event" | `docs-site/pages/ladder/5-tasks.md`, `6-deploy.md` | `packages/adapter-cloudflare/src/index.ts` lines 408–428: `scheduled(event, env, ctx)` handler in generated Worker entry; `wrangler.toml` cron triggers from `generateWranglerToml` | verified — code-level |
| 27 | Managed deploy uploads an existing build | docs-site `/ladder/6-deploy` | `packages/cli/src/commands/deploy.ts` requires authentication, a linked project, `dist/manifest.json`, and the optional managed adapter. CLI reference documents these requirements. | corrected — removed unimplemented-command and zero-config claims |
| 28 | "A file under `src/actions/` runs on the server, always; the browser never receives the module" | `docs-site/pages/reference/actions.md` | `pnpm test:selfhost-audit`, `tests/self-host-audit/actions.test.ts` (V2) builds a real project whose action file holds a credential-shaped constant and a `node:fs` import, then asserts that string appears in **no** file under `dist/static`, and that the page bundle carries the action id and the fetch endpoint instead. `packages/core/test/actions.test.ts` (A9) proves the esbuild plugin itself, including a symlinked project root, the form in which the containment check originally failed open. | verified by execution 2026-08-25 |
| 29 | "Throw an `HttpError` and the caller receives that status and message" (server actions) | `docs-site/pages/reference/actions.md` | `pnpm test:selfhost-audit`, `tests/self-host-audit/actions.test.ts` (V5) calls an action that throws `notFound()` in a **built** app and asserts a 404 with the message, and an action that throws a plain `Error` containing a connection string and asserts a sanitised 500 that does not contain it. Verified adversarially: replacing the structural check with `instanceof` turns the 404 into a 500, because each server bundle inlines its own copy of core. | verified by execution 2026-08-25 |
| 30 | "Same-origin only / JSON only / CSRF token" (server-action endpoint) | `docs-site/pages/reference/actions.md` | `tests/self-host-audit/actions.test.ts` (V4) drives a booted server over HTTP: missing token, token not matching the cookie, `Sec-Fetch-Site: cross-site`, and a form-encoded body are each rejected (403/403/403/415), and a cross-origin token request is refused. `packages/core/test/actions.test.ts` (A4–A7) covers the branches, including a request carrying neither `Origin` nor `Sec-Fetch-Site`. | verified by execution 2026-08-25 |
| 31 | "Server actions and middleware run in dev and Node output; not on Cloudflare/Lambda" | action/middleware references, self-host matrix, adapter READMEs | `tests/self-host-audit/actions.test.ts` and `middleware.test.ts` exercise built Node behavior. Adapter source bundles API routes and server pages, but does not wire server actions or `src/middleware.ts`. The supported runtime list includes Node, Docker, Fly, and Railway. | qualified — page support is not middleware/action parity |
| 32 | "Each server module is bundled separately, so a module-level value is not shared between them" (and the three generated `package.json` files) | `docs-site/pages/reference/build-output.md` | The split is what `tests/self-host-audit/loaders.test.ts` (L5) and `actions.test.ts` (V1) observe directly: L5 asserts `dist/package.json` pins what-framework to the version the project installed (the inner `dist/server/` and `dist/functions/` manifests carry `type` only, which is why the Docker guide installs from `dist/`), and V1 asserts action modules are emitted under `dist/server/actions/`. The consequence the page warns about is pinned by the two runtime fixes that needed it: `packages/core/test/loader.test.ts` and `actions.test.ts` (A3) both assert the shared object is reachable through a `Symbol.for` key on globalThis rather than a module-level binding. The page's own diagnostic command was run against a real build: `grep -c 'from "what-framework"' dist/server/pages/*.js` returns 4, and the same grep against `entry.js` returns 0. | verified by execution 2026-08-25 |
| 33 | "The browser receives `<head>` and everything up to the `<Suspense>` boundary immediately" (streaming SSR) | `docs-site/pages/reference/streaming.md` (Streaming a page) | `tests/self-host-audit/streaming.test.ts` (S1) reads the socket chunk by chunk against a built and booted app and requires the shell marker to arrive more than 40 ms before the resolved data of a 150 ms resource, across more than one chunk. Verified adversarially: with the streaming branch disabled the resolved data does not appear at all, because a synchronous render cannot await it. | verified by execution 2026-08-25 |
| 34 | "`vura dev` serves streamed pages through the same code path as a build" | `docs-site/pages/reference/streaming.md` (What streaming does not change) | `tests/self-host-audit/streaming.test.ts` (S3) boots the real `vura dev` against the same scaffold and applies the production assertions to it: chunk timing, the loader chain, a 404 from `throw ctx.notFound()`, and that a non-streaming page is left on the buffered path. Verified adversarially: disabling only the dev branch fails S3 while the production tests stay green. | verified by execution 2026-08-25 |
| 35 | "A streamed page skips the ISR cache" and "no `content-length`, and Vura does not set `transfer-encoding`" | `docs-site/pages/reference/streaming.md` (What streaming does not change, Headers) | The cache exclusion is structural: `vuraPagesHandler` matches streaming routes before delegating to the cached handler (`packages/core/src/runtime/pages.ts`). The headers are asserted both over HTTP against a booted server (S1) and at the unit level (`packages/core/test/streaming.test.ts`), which requires `content-length` and `transfer-encoding` to be absent. | verified by execution 2026-08-25 |
| 36 | "A thrown `HttpError` reaches the client with the right status from any bundle", and "a library error that happens to have a `statusCode` cannot pick its own HTTP status" | `docs-site/pages/reference/build-output.md` (bundle split) | `pnpm test:selfhost-audit`, `tests/self-host-audit/actions.test.ts` (V5) throws `notFound()` from an API route in a **built** app and asserts a 404. `packages/core/test/server-entry-runtime.test.ts` and both adapters' `artifact.test.ts` throw a driver-shaped error carrying `statusCode: 400` and a connection string from a real generated artifact, and assert a 500 whose body contains neither the password nor the host. Verified adversarially: removing the brand gate turns the 404 into a 500 and the 500 into a 400 with the connection string in the body. | verified by execution 2026-08-28 |
| 37 | "Once a query schema has run, `req.query` holds the validated values" | `docs-site/pages/ladder/3-api.md` (defineSchema) | `packages/core/test/runtime-api-app.test.ts` asserts it on the Celsian-backed app, `packages/core/test/validation.test.ts` on Vura's own validator, and both adapters' `artifact.test.ts` assert it from a real generated artifact, so the claim holds on every runtime rather than only the one the docs were written against. **Behaviour change in 0.8.0:** `req.query` previously kept the raw strings, which meant reading the ergonomic property handed back input that had skipped the schema. | verified by execution 2026-08-28 |
| 38 | "Declared cookie/header cache variants remain separate at the origin and never advertise shared caching; unsupported declarations bypass" | `docs-site/pages/reference/page-modes.md` | `pnpm exec vitest run packages/core/test/runtime-cache-privacy.test.ts tests/self-host-audit/cache-privacy.test.ts --maxWorkers=1`. Unit tests cover cookie array/string, authorization, named header, unsupported declarations and repeated query order. The packed Node application test builds and boots the real output, then checks two cookies, two languages and reordered query values. Before preserving `vary` in `buildWhatRoutes`, both the unit and packed tests served Alice's HTML to Bob. | verified by execution 2026-10-13 for 0.9.0 |
| 39 | "Page middleware does not authenticate server actions" | `docs-site/pages/reference/actions.md`, `middleware.md` | `pnpm exec vitest run packages/core/test/runtime-server.test.ts --maxWorkers=1`. A real Node server denies an anonymous page request with 401 but still issues an action CSRF token and executes an unprotected action with 200. Actions receive browser arguments, not an injected request/session; the docs require application-owned action authorization or an authenticated API route. | verified by execution 2026-10-13 for 0.9.0 |
| 40 | Standalone development pages reload automatically after a successful application-source edit; full reload resets browser state | CLI README | `pnpm exec vitest run packages/cli/test/dev-reload-standalone.test.ts packages/cli/test/dev-rescan-standalone.test.ts packages/cli/test/dev-ws-standalone.test.ts packages/cli/test/dev-task-auth.test.ts --maxWorkers=2`. Real HTTP/SSE, task generation, hot WebSocket identity, unchanged saves, broken edits, error recovery and resource cleanup are exercised. Application files under `src` are watched, not arbitrary external files, config or public assets. | verified by execution 2026-10-13 for 0.9.0 (full release gate plus a packed-tarball dev session: valid edit reloads, broken edit keeps the previous generation, fix reloads) |
| 41 | Optional Vite development uses native rendering/loaders/streaming, blocks private source HTTP paths, and refreshes or revokes current actions safely | Vite plugin README | `pnpm exec vitest run packages/vite-plugin/test --maxWorkers=2`. Tests execute real Vite HTTP, loader/layout data, hooks, progressive streams, native actions/CSRF, normal/raw/filesystem/symlink source requests, shared imports, removed exports and bounded registry cleanup. Client pages do not execute server loaders, and page middleware does not authenticate actions. | verified by execution 2026-10-13 for 0.9.0 (full release gate) |
| 42 | Scanner-created named catch-alls and dotted names retain route identity in runtime and generated artifacts | routing implementation and adapter output | `pnpm exec vitest run packages/core/test/scanner-pattern-parity.test.ts packages/core/test/match.test.ts packages/core/test/named-catchall-streaming.test.ts tests/named-catchall-artifacts.test.ts tests/cloudflare-route-collisions.test.ts tests/lambda-route-collisions.test.ts --maxWorkers=2`. The emitted CF and Lambda handlers execute; restoring old scanner, matcher or name maps fails their assertions. | verified by execution 2026-10-13 for 0.9.0; restoring the old matcher or SAM name map turns the row's tests red |
| 43 | Cloudflare and Lambda builds reject declared middleware or server actions they cannot execute | adapter READMEs | `pnpm exec vitest run tests/adapter-unsupported-surfaces.test.ts --maxWorkers=1` scans real declarations and requires rejection before target output exists. This does not add middleware/action support or certify provider deployment. | verified by execution 2026-10-13 for 0.9.0; removing the Cloudflare refusal turns all three Cloudflare assertions red |
| 44 | Tasks without an optional input schema build without a misleading missing-export warning while schema validation remains active | generated task build | `pnpm exec vitest run packages/core/test/task-entry.test.ts --maxWorkers=1` captures actual esbuild warnings and executes bundled schema-free/schema-bearing tasks, retries, memoized steps and suspension. No warning filter is disabled. | verified by execution 2026-10-13 for 0.9.0 |
| 45 | "Every response carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin` and `X-Frame-Options: SAMEORIGIN`; a header the app sets wins, and `security.headers` changes or removes them" | `docs-site/pages/reference/config.md` (Security headers) | `pnpm exec vitest run packages/core/test/security-headers.test.ts packages/cli/test/security-headers.test.ts packages/adapter-lambda/test/security-headers.test.ts packages/adapter-cloudflare/test/security-headers.test.ts tests/self-host-audit/security-headers.test.ts --maxWorkers=4`. The self-host audit boots a built app and checks a page, an API route, a public/ file, a client bundle, a 404, a middleware redirect, a route and middleware that set their own value, and `headers: false`. The unit tests cover the config check, the generated function and task entries, `vura dev`, an emitted Lambda handler and Worker, the Cloudflare `_headers` file, and the `createWorkerHandler` and `createLambdaHandler` wrappers. Not covered: a refused WebSocket upgrade. | verified by execution 2026-12-06 on fix/vura-r3-serving-defaults; on 466d128 the core test file fails at import (the helpers did not exist) and 22 of the other 29 new tests fail; the 7 that pass assert absence under `headers: false`. The 4 wrapper tests fail without their change |
| 46 | "Unhashed public/ files revalidate (`public, max-age=0, must-revalidate`) with a weak ETag and Last-Modified, and a matching If-None-Match or If-Modified-Since gets a 304; hashed `/_then/` bundles stay immutable" | `docs-site/pages/reference/page-modes.md`, `docs-site/pages/reference/config.md` (`static.publicCacheControl`) | `pnpm exec vitest run packages/core/test/static-precompressed.test.ts packages/core/test/public-cache-control.test.ts packages/adapter-lambda/test/asset-caching.test.ts packages/cli/test/dev-public-caching.test.ts tests/self-host-audit/static-caching.test.ts --maxWorkers=4`. The self-host audit boots a built app and checks the policy, the 304 and `static.publicCacheControl` on public/ only. The unit tests check one ETag per encoding, `*`, that If-Modified-Since is ignored when If-None-Match is present, and the same policy and 304 from `vura dev`. The Vite plugin leaves public/ to Vite's own server. | verified by execution 2026-12-06 on fix/vura-r3-serving-defaults; 18 new tests fail on the commit before the change, and the 3 `vura dev` tests fail without its change |

---

## Packages/\*/README.md inventory (Task 10)

Historical Task 10 inventory, retained to explain wording decisions. The
JavaScript packages are now published; their README claims are public and are
covered by the current release review. The native prototype remains private.

| Ref | File | Hit | Assessment |
|---|---|---|---|
| P1 | `packages/compiler-native/README.md` | "optional native-speed alternative" | Resolved (Task 10): wording replaced with "AST-based route scanner and JSX transformer written in Rust" — describes mechanism, not a speed claim |
| P2 | `packages/compiler/README.md` | "transforms routes, pages, and API endpoints into optimized build output" | Resolved (Task 10): "optimized" removed; new wording is "regex-based route scanning and JSX transforms" — descriptive, no unmeasured superlatives |

---

## Manifest contract foundation (0.8.2)

The dependency-free `@celsian/vura-contract` package validates legacy/v1
manifest metadata and evaluates explicitly declared target capabilities.
`pnpm verify:contract` proves a contract-only tarball installation with no
transitive dependencies, executable ESM parsing/refusal, and strict TypeScript
declarations without Node or DOM ambient types. The scanner compatibility
suite is `packages/core/test/manifest-contract.test.ts`.

Row 16 ledger addition: the new contract tarball measured 13,780 bytes on
Node 22.13.1, including declarations, source maps and its normative README.
Its initial ceiling is 14,000 bytes (220 bytes of headroom); existing package
ceilings are unchanged. This is a packaging limit, not a browser bundle size
or comparative speed claim.

The prerelease consistency review added 490 packed bytes over the first
13,290-byte candidate to reject contradictory workload/placement metadata
before target admission. This initial ledger measures that corrected artifact;
it does not relax any existing package's ceiling.

This foundation does not switch build producers to v1, adopt the parser in
deployed readers, establish a legacy-admission cutoff, or certify target
support. Reader adoption and registry publication are separate release gates.

## Sign-off

### October 8 source-candidate package-size ledger

The existing `pnpm package:size` gate rejected the added development-runtime
features; it was not skipped. With Node 22.23.3 and pnpm 10.11.0, the unchanged
framework source at `59c61d3` packs the CLI at 56,794 bytes and the Vite plugin
at 14,309 bytes. The final local-development candidate packs them at 60,129
and 19,346 bytes respectively: additions of 3,335 and 5,037 bytes, not application-browser
runtime measurements.

The CLI addition pays for automatic full-page reload, bounded dev-only SSE,
all-`src` watching, transactional module generations, task dispatch snapshots
and fail-closed middleware recovery. The plugin addition pays for shared
native rendering/loaders/streaming, action stubs and lifecycle isolation,
private-source HTTP boundaries and dependency-aware refresh. Test fixtures
are not included in either package's `dist` payload.

Measured ceilings move only for these packages: CLI 58,000 → 60,200 bytes
(71 bytes above the measurement), plugin 16,000 → 19,500 (154 bytes above).
Every other ceiling and the core source-LOC budget remain unchanged. Re-run
`pnpm build && pnpm package:size` for the exact final candidate; later edits
must still fit the ledger. This is source-candidate accounting, not a claim
that new npm versions or a provider deployment have shipped.

The free-tier `create-vura` default (#162) moves one more ceiling. The packed
tarball measured 8,932 bytes on main at `69328bb` and 9,922 bytes with #162
(+990 bytes for the `--hot`/`--tasks` opt-ins and the generated README), which
left 78 bytes under the old 10,000-byte ceiling. The ceiling moves to 11,500
bytes, about 16% above the measurement, so the next scaffold text change does
not need its own ledger entry. Every other ceiling is unchanged.

### 0.8.3 publication verification — 2026-09-07

All nine packages are available as 0.8.3 and carry the `latest` dist-tag.
The immutable release payload is `b31081ad06d06eb2b2e06621f9150efe6684fa66`.
The initial publisher stopped before uploads because its account-wide npm
lookup hit an organization-permission endpoint. Reviewed tooling at
`36b00859316aca21222cc14d1a94dae8594f2ec4` uses package-specific collaborator
checks and proves all tagged package/build inputs unchanged before recovery.
The tag was not moved and no package version was republished.

The [recovery workflow](https://depot.dev/orgs/wbjkqlz33v/workflows/5fd1l901qr?repo=CelsianJs%2Fvura)
passed the complete release gate (1,282 tests), uploaded all nine packages, and
passed registry install/import, CLI, scaffold build/boot and adapter-load smoke.
Its registry artifact is `8982606003146560`. A separate clean registry consumer
accepted legacy input, rejected unknown versions and non-task schedules through
the published Node build API, and confirmed rejection created no output files.
The live docs returned 200 with the v0.8.3 badge. This Depot publication has no
npm provenance attestation; provider certification, managed customer-flow
acceptance, and enterprise readiness are not implied.

### 0.8.3 candidate — scoped agent factual review, 2026-09-07

Reviewed the Node-reader release payload and independently published What
0.13.8 / Celsian 0.6.3 baseline. The nine public JS packages are synchronized;
the native prototype remains private. Readers validate before build output
changes, preserve compatible unversioned input, and reject non-task schedules.
No versioned producer, legacy cutoff, or provider-capability rollout is implied.

The clean `pnpm release:check` passed at `a0cb60e` with Node 22.13.1 and pnpm
10.11.0: 1,274 tests across 98 files, hygiene/build, production audit, all nine
packed-consumer checks, unchanged package-size ceilings, publish dry-run, and
clean-tree assertion. The two-worker release profile retains all test/hook
deadlines. Later release-gate comments do not change execution; public package,
scaffold and docs-site inputs remain unchanged from candidate `5f4778a`.

Fresh packed `create-vura` consumers passed npm and pnpm installation, build,
production pages/APIs/404s, and CLI checks. The npm consumer additionally passed
WebSocket and browser counter interaction. The pnpm consumer's nested
core/compiler/contract resolved to its own 0.8.3 tarballs; frozen installation
and build also passed after moving the source/lock/tarballs to another directory.
This tests candidate artifacts, not unpublished registry versions or source
aliases. Independent review and CI evidence is attached to release PR #147.

Candidate docs built 33 pages. Local desktop/mobile navigation and 48 links from
11 README files were checked, including destination content and anchors. The
protected Vercel preview was not bypassed; local rendering is not live 0.8.3
deployment proof. npmjs.com HTML pages blocked scripted access, so registry
metadata was checked separately. Known non-blocking findings remain: mobile
homepage overflow, missing description/canonical metadata on documentation
pages, and an optional task-input build warning. No new speed claim is made.

This is agent factual verification, not human visual acceptance, managed
customer-flow approval, provider certification, or publication approval.
Final tag/registry verification and live release-version checks remain pending.

### 0.8.1 candidate — scoped agent factual review, 2026-09-06

Reviewed by the claims-audit agent against source baseline `d25a6d9` and the
documentation corrections in this change. This is an **agent review**, not a
human visual acceptance or a publication approval. Checked scope: ordinary
self-hosted versus durable task semantics, checkpoint/idempotency limitations,
implemented CLI deploy requirements, private-beta signup disclosure, adapter
middleware/action limitations, emitted artifact locations, scaffold route modes,
and dependency/CI references. Historical signoffs below remain historical.

Reproduce focused behavior checks with
`pnpm exec vitest run packages/core/test/task-steps.test.ts packages/cli/test/deploy-command.test.ts --maxWorkers=2`
and build the public content with `pnpm docs:build`. The focused tests mock the
upload adapter and exercise step replay with supplied checkpoints; they do not
prove a real managed deployment or exactly-once external effects. A repeated
`runTaskOnce` with the same run ID but no persisted steps repeats its effect,
which is why the docs require idempotency for non-idempotent writes.

Fresh Node 22.13.1 evidence for this content change: the focused suite passed
22/22 tests across two files; the TypeScript workspace build and hygiene lint
passed; the docs build emitted 33 pages. Output assertions on the create,
deploy, tasks, and adapters pages confirmed the corrected text was rendered and
the corresponding stale statements were absent. These are scoped results, not
the final whole-release gate.

The independent browser audit observed the signup page requiring a private-beta
access code; no registration was submitted. Final merged-commit CI, full-suite
counts, package sizes, packed smoke, registry publication and live admitted
signup/deploy need their own release evidence. No blanket re-verification of
every historical row or unmeasured performance claim is asserted here.

### Historical reviews

Signed off: claims-review agent (independent), 2026-06-11, vura v0.4.0, docs-site commit de932e2 — all rows verified against the built site; vura.io cutover pending merge.

Signed off: v0.5.0, 2026-06-12 — new-in-0.5 claims (dev WebSockets, origins allowlist, cache config wiring + env-only secrets, req.parsedQuery, A0–A12 audit) verified empirically by the release smoke-audit (fresh scaffold from packed tarballs, real ws frames, cache HIT across process restart, browser-checked docs) attached to PR #25; vura.io live with the v0.5.0 badge.

Signed off: v0.5.14, 2026-07-16 — no new marketing claims; managed Function/Dedicated placement wording, the 15 KB managed-adapter ceiling, and the v0.5.14 docs badge were checked against packed artifacts, the 775-test suite, the A0–A12 self-host audit, the built 30-page docs site, and the recursive link scan.

Signed off: v0.7.0, 2026-08-25. New-in-0.7 claims (rows 28 to 32: server actions run server-side and never reach a browser bundle, HttpError statuses survive the bundle boundary, the endpoint's same-origin/JSON/CSRF gates, the honest per-target support table, and the build-output/bundling model) verified by execution against a real built and booted scaffold, plus a manual browser pass in `vura dev` and against a production build. Rows 4, 19, 21, 22 re-read; row 19 recounted to 956 unit tests and 62 audit assertions. Row 16 ceilings updated for core (182 KB) and the CLI (56 KB).

Signed off: streaming SSR, 2026-08-25. Rows 33 to 35 verified by execution against a built and booted scaffold and against a real `vura dev`, each one adversarially re-checked by disabling the code path under test and confirming the assertion fails. Row 19's counts are stale again and are recounted at the next release.

Signed off: v0.8.0, 2026-08-28. New-in-0.8 claims (rows 36 and 37) verified by execution against real built artifacts on all four runtimes, each adversarially re-checked by restoring the pre-fix code and confirming the assertion fails. Row 8's dependency versions re-read at `what-framework ^0.13.4` / `@celsian/core ^0.6.1`. Row 19 recounted to 1,006 unit tests across 80 files and 75 audit assertions. Row 16 re-measured, with the CLI ceiling raised because it was actually breached and core's raised because 722 bytes of headroom is not a guard. Rows 33 to 35 re-read unchanged. `docs-site/pages/reference/build-output.md` was corrected in this release: it stated that Celsian's error handler reads `error.statusCode` structurally, which stopped being true in Celsian 0.6 and is the defect row 36 now covers.

Signed off: v0.9.0, 2026-10-13, agent factual review (not human visual acceptance). New-in-0.9 claims (rows 38 to 44) re-run by their own commands on release commit `3404ec0`: 20 files, 141 tests passed. Rows 42 and 43 were adversarially re-checked on #161 by restoring the old matcher, SAM name map and Cloudflare refusal, which turned their assertions red; row 38 by reverting the `vary` forwarding (10 of 11 privacy tests red). Row 21 re-run: the default scaffold emits 11 files. Row 8 floors re-read at What `^0.13.11` / Celsian `^0.6.6`. Row 16: all nine tarballs within limits at 0.9.0 (create-vura 9,922 of 11,500; Cloudflare 19,975 of 20,000 is the tightest). Row 19: `pnpm release:check` on Node 22.23.3 passed 113 files with 1,388 tests (2 skipped); the self-host audit passed 9 files with 90 tests at #161's head. Release smoke from the packed 0.9.0 tarballs on Node 22: the default scaffold ran `vura dev` (pages and both Functions 200, unknown API 404, live reload on a valid edit, previous generation kept on a broken edit), built "2 serverless, 0 hot, 0 task" with no Dockerfile, and served every route in production; the `--hot --tasks` scaffold built "2 serverless, 1 hot, 1 task" with `Dockerfile` and `fly.toml`, and two WebSocket peers connected to `/api/chat`. The docs site built 35 pages with the v0.9.0 badge and rendered in a headless browser. Known limitation: in standalone dev, a page first requested after a broken edit is compiled from the broken source and returns 500 until the edit is fixed. Registry and live-badge evidence are recorded after publication.

### 0.10.0 candidate qualification (2026-12-04)

Row 8 now uses the What 0.15 family. For row 38, taking the whole request in a loader skips storage even with declared variants. A packed consumer on real Redis 7.2.7 retained a public HIT across a server and Redis restart, served concurrent request-aware renders privately, and left the populated legacy namespace untouched. The WebSocket peer remains optional. The 0.10.0 core, CLI and Vite plugin tarballs declare `^8.23.1`; a generated hot app installed the emitted production pin and completed a handshake on Node 20.20.0. These are local release-candidate results. Provider deployment and publication require separate evidence.
