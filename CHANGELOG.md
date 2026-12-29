# Changelog

## 0.14.0 - 2026-12-28

Apps that use Prisma start and build. Upgrade all nine published Vura JavaScript packages together, then build and deploy again. [The upgrade notes](./docs/releases/v0.14.0.md#how-to-update) have the command. Dependencies are unchanged from 0.13.2.

- **An app that imports `@prisma/client` starts, after `vura build` and in `vura dev`.** Prisma's client reads `__dirname` as it loads, and a Node server bundle had none: the server ended with "Cannot determine intended module format", and `vura dev` with "__dirname is not defined in ES module scope". The client of Prisma 4.10 to 6 now gets both names, with the folder and file of the bundle. An app without it sees no change: `typeof __dirname` stays `'undefined'` there. With that client, the server also reads the `.env` of the folder it starts in, as it does unbundled. Variables that are set win. With Prisma 4 to 6, a relative path in `DATABASE_URL`, such as `file:./dev.db`, counts from the schema's folder, as it does unbundled. Needs Node 20.11 or later. The Lambda adapter's functions do not get this, and still stop on Prisma's client, as in 0.13.2.
- **The query engine of Prisma 4 to 6 goes into `dist/server`, beside the bundle.** Prisma's client looks there first. Without it, a server started from another folder, or an image made from `dist` alone, ended with "could not locate the Query Engine". List every system the server runs on in `binaryTargets` before you build, for example `["native", "debian-openssl-3.0.x", "linux-arm64-openssl-3.0.x"]`. Each engine adds 14 to 20 MB. The generated `dist/Dockerfile` then installs OpenSSL and the CA list, which `node:22-slim` lacks and the engine needs. Prisma 7 has no engine file.
- **An API route or task whose Prisma client needs Node runs on dedicated compute, not as a Worker function.** Since 0.12.0 such a route with Prisma 6 or 7 failed the whole build with "No loader is configured for ".wasm" files", and with Prisma 4 or 5 its Worker threw as it started. The build now names it in the warning about routes that need Node. The same goes for any package whose Workers build imports a `.wasm` file, which failed the build too. What runs in a Worker today stays there: `@prisma/client/edge`, a Prisma 6 client generated with `--no-engine` for Accelerate, the enums of a Prisma 7 client, and a route, page, action or middleware whose files import Prisma but use nothing of it. With Prisma 4 or 5 there are two exceptions, which move although they ran: a route that loads the client in one branch with `await import()` or in a `try`, and a route that sets `globalThis.__dirname` itself before the client loads. Import from `@prisma/client/edge` to keep either in a Worker. The generator `prisma-client-js` of Prisma 7 with an `output` of its own still fails its queries in a Worker: give those routes `compute: { class: 'dedicated' }`.

See [the upgrade notes](./docs/releases/v0.14.0.md).

## 0.13.2 - 2026-12-28

A fix for apps with a `src/middleware.ts`. Upgrade all nine published Vura JavaScript packages together, then build and deploy again. `npm update` changes nothing in an app made by `create-vura`: [the upgrade notes](./docs/releases/v0.13.2.md#how-to-update) have the command. Dependencies are unchanged from 0.13.1.

- **Middleware runs for every address of a path that its matcher names.** The matcher was compared with the address as it was sent, while files, pages and routes are found by the decoded address. In 0.7.0 to 0.13.1 a request could therefore reach something under a matcher without its middleware. An address that cannot be decoded, or that climbs above the root, now runs the middleware too. `ctx.params` is empty then.
- `ctx.pathname` has no needless escapes any more, and the others are in capitals: `/%7Eme` is `/~me`, `/%c3%bcber` is `/%C3%BCber`. What `encodeURIComponent` writes stays as it is. The values in `ctx.params` follow the same rule.
- `vura build` writes its own version into `dist/manifest.json`, as `vuraVersion`. A host can tell from it which builds have this fix.
- When an address with an escaped or doubled slash leads to a file, middleware on the Node server sees the file's own address in `ctx.pathname`, `ctx.url` and `ctx.request`.

See [the upgrade notes](./docs/releases/v0.13.2.md).

## 0.13.1 - 2026-12-27

Upgrade all nine published Vura JavaScript packages together. Dependencies are unchanged from 0.13.0.

- **`enqueue()` returns the run ID on the Vura Platform** (#244). The platform puts `{ runId, status }` inside `data`, and 0.13.0 and earlier returned that reply without a top-level `runId`. The task ran either way. `step.enqueue()` records the run ID too.
- **`enqueue()` throws an `HttpError` with status 502 when a successful reply has no usable run ID** (#244). It returned an empty or partial result before. If `VURA_TASK_ENQUEUE_URL` points at your own service, reply with `runId`, at the top level or inside `data`. A top-level `id` alone is no longer accepted there.
- When the platform refuses a task, the error message has the reason instead of `[object Object]` (#244).
- The [tasks guide](./docs-site/pages/reference/tasks.md#run-a-generated-task-on-your-own-queue) shows how to run a generated task on your own queue (#245).

See [the upgrade notes](./docs/releases/v0.13.1.md).

## 0.13.0 - 2026-12-23

Upgrade all nine published Vura JavaScript packages together. Dependencies are unchanged from 0.12.2.

### Fixes

- **A page that imports a server action gets the fetch stub, however the import is written.** In 0.7.0 to 0.12.2, an import through a tsconfig alias, a package.json `imports` key, a workspace package, a linked folder or a re-export through one of them put the action's own code in the page's browser file and ran it there. In 0.7.0 and 0.8.0, so did a relative path that ends in `.js`. The build now goes by the file an import leads to, in `vura build`, `vura dev` and the Vite plugin. Build and deploy again to get the fix.
- The Vite plugin's dev server goes by the file a URL leads to when it refuses the source of actions, API routes and middleware. It also refuses the server code that `vura build` leaves in `dist/` and `.vura/`.

### Breaking changes

- **Files in `src/actions/` that had no endpoints can have them now.** The build did not see `export const addTodo: AddTodo = async ...` and `export { addTodo }` as server actions, and now it does. A file in `src/actions/` whose functions are all written this way had no endpoints before and has them now. Anyone who can reach the server can call them, even if no page imports the file, and the server loads the file when it starts. **Check that each function the file exports authorizes its caller, or move the file out.** `vura dev` prints the list of actions, and `dist/manifest.json` has it under `actions`. Cloudflare and Lambda builds, which do not support actions, stop at such a file and name it.
- **`vura build` stops when browser code uses something from `src/actions/` that is not an action of the app.** The error names the page and the file. An app that built before can stop at:
  - A constant, an object, a class, an enum or a default export of an action file. By a relative import a constant reached the page as a function, and from there the server as `null`.
  - A function that is not written as `export async function addTodo`, `export const addTodo = ...` or `export { addTodo }`: a generator, one that comes from `export const { addTodo } = ...`, one that a `let` gets later, or one with a letter outside ASCII in its name.
  - A helper in a folder such as `src/actions/_shared/`, a file in a linked folder, or a file that is not `.ts`, `.tsx`, `.js` or `.mjs`. The server registers no action from these. A page got the file itself, or a stub whose calls were answered with a 404.
  - An action of another Vura app in the same repository, which is a package with Vura in its `dependencies` or `devDependencies`. It has no endpoint in this app.
  - A copy or a hard link of an action file, which some package managers make to install a `file:` dependency.
  - A name that an index file lists and no file exports. That was a warning at most, and the click did nothing.

  Move what the browser needs to a file outside `src/actions/`, for example to `src/lib/`, and import it from there on both sides. If you load an action file with `import()`, `require()` or as a whole namespace, import its actions by name or move its other exports out, because these forms take every export. Types and what only a `loader` uses still work.

  The build reads an action file without running it, so two things do not stop it. A small function that an action file exports, such as `formatPrice`, is an action too: a page calls it on the server and gets a promise. A value that could be a function for all the build can tell gets a stub that no endpoint answers. Examples are `z.object({})`, `LIMITS.max`, `process.env.KEY ?? 'x'` and `(60 * 60) * 24`. By a relative import both were like this before. If your pages named an action file in another way, look for them and move them out as well.

### Other changes

- An index file such as `src/actions/index.ts` can pass on the actions of other files, with `export *`, `export { addTodo } from` or `export * as`. By a relative path it gave a page nothing before.
- Cloudflare and Lambda builds that stop at server actions name the files. They no longer stop at a file in `src/actions/` that exports only plain values.
- The docs and new projects run the CLI as `npx @celsian/vura-cli`, by the name of its package. If `AGENTS.md`, `README.md` or the MCP settings of your project say `npx vura`, change them the same way.

See [the upgrade notes](./docs/releases/v0.13.0.md) for what to do, in order.

## 0.12.2 - 2026-12-22

Upgrade the Vura packages you use together. External dependencies are unchanged from 0.12.1.

- Opt in to `page.imagePreloads` for a local image or responsive source set. Hints appear in the document head, including for streamed pages. Pages without hints keep their existing markup.
- Use `vura build --worker-pages-only` for eligible server-page apps. It validates Worker coverage before omitting Node output. Keep the normal build for mixed apps and self-hosting.
- An incomplete or changed cached platform Worker module now triggers a rebuild.
- On macOS, standalone development recovers missed saves and Vite honors an explicit polling request. The normal Vite watch settings still take precedence.
- The self-host walkthroughs request the chat example with `--hot`. The starter now explains that its managed adapter is included and that hosted sign-up requires an access code.

See [the upgrade notes](./docs/releases/v0.12.2.md) for scope and limitations.

## 0.12.1 - 2026-12-11

Upgrade all nine published Vura JavaScript packages together. Dependencies are unchanged from 0.12.0.

- **`create-vura` says how an app runs on the Vura Platform** (#232). The generated AGENTS.md says server pages and API routes run as serverless Workers unless marked hot or moved to hot, and one Node process serves them only when self-hosted. Hot routes on Vura need hot approval and an active paid plan; the deploy checks both (`HOT_APPROVAL_REQUIRED`, `HOT_BILLING_REQUIRED`). The README and the `--hot` help say the same about hot routes.
- **The scaffolded `/api/health` reports a true uptime** (#232). It took its start time at module load, where a Worker reports `Date.now()` as 0, so uptime read about 57 years. It now takes the start on the first request.
- **`vura build` writes `dist/static/404.html` for an app with pages** (#232), with no adapter or the Vura adapter, unless the app has its own `public/404.html`, which is copied there instead. The Vura edge answers a miss from the static root's `404.html`, so an unmatched page path gets the same HTML 404 the Node server renders. Unmatched paths under `/api/` still answer with JSON. Cloudflare and Lambda adapter builds are unchanged.
- The workerd test for the 1 MiB action body limit is deterministic (#233). It streams exactly limit plus one byte with no Content-Length, so the Worker reads the whole body before its 413. The old 2 MiB body could make workerd reset the connection, which failed CI now and then.

## 0.12.0 - 2026-12-09

Upgrade all nine published Vura JavaScript packages together. What Framework stays at `^0.16.0` and CelsianJS at `^0.8.0`. `@celsian/vura-core` adds one runtime dependency, `@babel/parser` `^7.29.17`, which the build uses to read bundles and the middleware's matcher.

- **`vura build` writes server pages, server actions and middleware as Worker functions.** Beside the API functions in `dist/functions/`, it writes `vura_pages` (every server page, behind the middleware), `vura_actions` (`/__vura/action`, with the global hooks and `api.bodyLimit`) and `vura_middleware` (the middleware alone, for a host to ask before it serves a static file). They run on workerd with `nodejs_compat`, and the Node built-ins it provides stay imports. Hybrid pages stay prebuilt files. `dist/server/entry.js` still serves every page, so Node deployments are unchanged.
- What a Worker cannot run stays on the hot server, and the build says so in one warning: a page with `compute: { class: 'dedicated' }`, a page that imports something workerd lacks such as `node:sqlite`, and a page that generates code (`eval`, the `Function` constructor, WebAssembly from bytes) where a request can run it. The build reads the bundle's syntax tree for that. Code generation at a module's top level, which workerd allows at startup, does not count, and neither does a guarded feature check or zod 4. Only that page is left out, and a page the check flags wrongly can say `compute: { class: 'function' }`. `build: { workerFunctions: false }` turns Worker functions off for a Node-only deployment.
- Each API function in `dist/functions/` now runs `src/middleware` first, as the Node server does, and answers a middleware error with the Node server's 500. When the middleware cannot load in a Worker, every API route answers 503 rather than run unguarded, and the manifest places the middleware on the hot server.
- **`pg`, and any dependency that requires a Node built-in, builds and runs in Worker functions and on the Node server.** `vura build` failed on `pg` with "Could not resolve "dns"": its CommonJS calls `require('dns')`, and the API, task and hooks bundles knew only 21 built-ins by name. Every built-in workerd provides under `nodejs_compat` now stays a `node:` import in every Worker bundle, and so do `cloudflare:` modules such as `cloudflare:sockets`. A `require()` of one gets a small CommonJS module that imports it, because an ES module Worker has no `require`. Before, even `require('events')` stopped the Worker at startup with "Dynamic require of "events" is not supported".
- Worker bundles resolve packages to their Workers build (the `workerd` and `worker` export conditions). `new pg.Client()` threw "CloudflareSocket is not a constructor" because pg-cloudflare's socket exists only under `workerd`. A package without `exports` resolves through its `main` field, then `module`, so tr46's `require('punycode/')` finds the npm package punycode and a `require()` of node-fetch 2 gets its CommonJS build, as on Node.
- The Node server bundles give a dependency's `require()` a real `require`. A `require('dns')` stopped `node dist/server/entry.js` at boot with "Dynamic require of "dns" is not supported". They keep every Node built-in external by its exact name, including `inspector/promises` and `readline/promises`, which esbuild's own list lacks. `require('punycode/')` (tr46), `string_decoder/` and `process/` (readable-stream) name npm packages, not the built-ins, so they are bundled. The built-in lists are fixed, so the output does not depend on the Node version that builds.
- `vura build` prints the count of serverless, hot and task API routes after the build, from the built manifest, so it matches the route table.
- API, task and hooks Worker bundles bundle `ws` like any package, as the pages function does. As an external it stopped the Worker with "Module not found".
- API, task and hooks Worker bundles no longer declare their own `process`. With `nodejs_compat`, workerd provides it, and the declaration made a dependency's `import process from 'node:process'` fail with "Identifier 'process' has already been declared".
- An API route or task whose Worker function needs a built-in workerd lacks, such as `node:sqlite`, runs on dedicated compute instead. The build warns once, naming each route, the built-in and the file that imports it, and a cached build warns the same. The manifest gives the route `kind: 'hot'` and a task keeps `kind: 'task'`, both with `compute: { class: 'dedicated' }`, and `dist/functions/` leaves out its function. A hooks file that needs one moves every serverless API route, since the hooks run before each. The Node server serves them as before. This applies with no adapter or the Vura adapter, which deploy `dist/functions/`. Another adapter, such as Lambda, builds its own output from the manifest, so the manifest stays as it is and the warning says the Worker functions throw when they start. A page, action or middleware that needs one stays on the hot server, with the built-in named as the reason.
- With the Vite plugin, an edit to an API route, action or hooks file could leave `vite dev` serving the old code until the next edit. The plugin rebuilt from the one change event the watcher sends per write. When another plugin's `watchChange` hook kept Vite from invalidating its SSR module graph in time, it loaded the old module. When the event came between a writer's truncate and its write, it read an empty file and dropped the route. It now invalidates the changed files itself, and waits up to 100 ms for an empty file to be written, as Vite does before a hot update.
- **`vura deploy` and `@celsian/vura-adapter-vura` upload `node_modules` only when the platform runs part of the build on the hot server.** A build whose Worker functions serve every server page now uploads `dist/` alone. Before, any server or hybrid page made the deploy require `package.json` and `node_modules` in the project root. The adapter places the build as the Vura Platform does: a page or route that asks for dedicated compute, a server page no `vura_pages` function serves, server actions with no `vura_actions` function, and the API routes behind middleware that cannot run in a Worker still need them. The refusal now names each of those and why, names the directory it checked, and offers `vura-platform deploy --git`, which builds on the platform instead. A function table with two functions of one kind or a relative route pattern is refused as malformed rather than met with a request for `node_modules`. Hybrid pages are prerendered, so they never need them. A build without the `functions` table (Vura 0.11, or `build: { workerFunctions: false }`) needs them for any server page, as before.
- The manifest gains an optional `functions` table. `@celsian/vura-contract` gains `resolvePagePlacement`, `resolveMiddlewarePlacement`, `middlewareMayRun` and `pageComputeClass`. The table is additive: schema 1 is unchanged, no required feature is added, any page `compute` it accepted before it still accepts, and a reader that ignores the table keeps every server page on the hot server.

## 0.11.0 - 2026-12-08

Upgrade all nine published Vura JavaScript packages together. What Framework moves to `^0.16.0` and CelsianJS moves to `^0.8.0`.

- **Build engine incremental cache and bounded-memory precompression.** `vura build` adds a content-addressed incremental build cache under `.vura/cache/build` (invalidated by project file-tree signature, `tsconfig.json`, `vura.config.*`, `package.json`, and input SHA-256; always re-rendering build-time HTML fresh; `VURA_NO_CACHE=1` to bypass) and caps adaptive Brotli `BROTLI_PARAM_LGWIN` at 16 with a 4-slot native encoder semaphore.
- **Security and HTTP parsing hardening.** `documentShell` now HTML-escapes stylesheet `href`, script `src`, and preload `href` attributes, validates meta attribute names, and escapes closing `</style` tags inside inline styles. Production Node (`startVuraServer`), standalone `vura dev`, `vura admin`, the Vite plugin, and WebSocket upgrades all parse requests through shared `parseIncomingUrl`, rejecting malformed `Host` headers and protocol-relative request targets (`//evil.com`) with `400 Bad Request`. `vura admin` now validates admin tokens in constant time (supporting both `X-Vura-Admin-Token` and legacy `X-Then-Admin-Token`), `/__tasks` prefix matching is exact across dev and prod, Lambda pages asset resolution enforces `realpath` symlink containment, and `VURA_TASK_SECRET`, `VURA_CORS_ORIGIN`, and `VURA_SHUTDOWN_TIMEOUT` work alongside legacy `THEN_*` environment variables.
- **Raw `Response` header and `Set-Cookie` parity across serverless targets.** Handlers returning a raw `new Response(...)` in `dist/functions/`, Cloudflare Workers, and AWS Lambda now merge headers and `Set-Cookie` values written via `reply.header()` or `cookieSession` without overwriting the response's own `Content-Type` or cookies. Generated server entries, Cloudflare `wrangler.toml`, and Lambda `samconfig.toml` now serialize interpolated strings with `JSON.stringify`.
- **CLI packaging, `--version`, and dev error overlays.** `@celsian/vura-cli` now exposes `main`, `types`, and conditional `exports` (`types`, `import`, `default`). Both `vura` and `create-vura` support `--version` / `-v`, `create-vura` rejects unknown flags instead of ignoring them, and development servers render an escaped error overlay showing error name, message, source location, and stack trace (production responses remain masked).
- **Strict TypeScript, AST linting, Rust tests, and CI hardening.** All 9 TypeScript packages compile under `strict: true`, `noImplicitAny: true`, and `noUnusedLocals: true`, backed by a TypeScript AST static linter in `pnpm lint` (checking directives, `debugger`, dynamic eval, explicit `any`, library `process.exit`, unguarded URL parsing, circular imports, and Rust safety). `packages/compiler-native` aligns its Cargo/npm version (`0.10.0`) and 7 NAPI targets, adds 11 Rust unit tests with zero warnings/unsafe/unwrap, and runs `cargo fmt --check`, `cargo clippy -D warnings`, and `cargo test` in CI. Default `vitest.config.mts` excludes `tests/self-host-audit/**` so CI no longer duplicates the self-host audit suite across the Node matrix.
- **Node 24 and 26 are supported.** Every package's `engines.node` is now `>=20` instead of `>=20 <23`, which refused Node 24 and 26, the current LTS lines. CI runs the full suite on Node 20, 22, 24 and 26. Node 20 stays supported. Node 25 and later do not bundle Corepack, so contributors on those versions install it with `npm i -g corepack`.
- Published packages no longer include declaration maps (`.d.ts.map`). They pointed editors at `src/`, which is not published, so go-to-definition opened a missing file; editors now land on the `.d.ts`. Source maps stay, for TypeScript line numbers in stack traces. `pnpm package:size` fails if a tarball packs one again.
- **`vura mcp` serves the project to coding agents over MCP** (stdio, no new dependency). Its tools return the route manifest, route placement and placement advice as JSON, run `vura build`, and give any command's flags. The scaffold's `AGENTS.md` names it. See the CLI reference for the `.mcp.json` entry.
- **`getLogger()` and `createLogger()` mask credential fields.** A field named `password`, `token`, `secret`, `authorization`, `cookie`, `apiKey` or one of the other names in the logging reference prints as `"[REDACTED]"` at any depth, in JSON and pretty output. Names that only contain those words, such as `tokenCount`, print as before. `getLogger().info('x', { password: 'hunter2' })` used to write the password in clear.
- `vura tasks list`, `vura teams list` and `vura projects list` take `--json` and then print only JSON on stdout, like `vura manifest --json`. `vura mcp` gains a read-only `vura_tasks_list` tool over `vura tasks list --json`.
- With `--json`, a command that fails now also prints `{ "error": { "message": "..." } }` on stdout, so a script or agent that parses stdout gets JSON either way. The exit code (1) and the text on stderr are unchanged. Before, stdout was empty on failure.
- **Scheduled tasks apply retries and per-attempt timeouts on Cloudflare Workers and AWS Lambda.** Their handlers receive the same `ctx.step` API and cron input as the Node server. On Lambda, `input._schedule` now holds the configured cron expression instead of the EventBridge rule ARN.
- **Fixed:** on Lambda, a response body of a type the adapter did not list as binary was sent as UTF-8 text, which corrupts every byte above 0x7f: `application/wasm`, `application/gzip` and `application/x-tar` among them, and any byte body with no content type. Now only text types (`text/*`, JSON, JavaScript, XML, form bodies and the `+json` and `+xml` types) go out as text, and everything else is base64, which API Gateway decodes to the same bytes. `createLambdaHandler` and the generated handlers use the same rule, and both fall back to the API domain for an empty `host` header.
- **Route scanning honors `pages.dir`, `api.dir`, `pages.defaultMode` and `api.defaultKind`.** The CLI uses the same configuration for development, manifest inspection and production builds. Vite dispatches registered routes when `api.dir` is `api` while continuing to protect server source files.
- Standalone and Vite development recognize a final slash on page and API routes, as the built Node server does.
- **Public archive downloads keep their original bytes.** The Node build keeps generated public encodings under `dist/precompressed-public` and negotiates those copies for base asset URLs.
- **Build failures before publication preserve the previous `dist/`.** `vura build` stages the browser, server and adapter artifacts before replacing the local output. The managed adapter packages staged artifacts under `dist/` in its archive.
- `vura build` makes a fixed number of esbuild calls instead of one per page, layout and route (1,132 down to 7 for a 300-page app), with byte-identical output. Build-time rendering now imports each page and layout module once, so a layout's module-level state is shared across the pages prerendered with it, as it already was in the production server.
- **Browser bundles from `vura build` are minified and built in What production mode** (`__WHAT_DEV__` defined as `false`), as What documents for production builds. Set `build.minify: false` in `vura.config` to keep them readable. `vura dev` is unchanged.
- Browser bundles resolve What Framework through its `production` export condition, which leaves What's development error catalogue out. The starter's `/dashboard` bundle drops from 235 KB to 56 KB (20 KB gzip).
- The Node production server sends static files compressed. `vura build` writes brotli and gzip copies of compressible files of 1 KiB or more in `dist/static` and `dist/public` (turn off with `build.precompress: false`; skipped when an adapter is set), and the server picks one by `Accept-Encoding`. Content-hashed client bundles are now cached as `immutable` instead of revalidating on every load.
- `vura dev` without Vite rebuilds only the bundles that import a saved file, instead of every page, layout, API route, action and browser bundle in the app. A save to one page of a 300-page app made 542 serial esbuild calls; it now bundles that page's server and browser bundle, and an API save bundles that route alone. Adding, removing or reconfiguring a route still rebuilds everything, in one esbuild call per bundle kind (3 instead of 542). Modules a save does not touch now keep their instance, and so their module-level state, across the reload.
- `create-vura` writes an `AGENTS.md` for coding agents: the project's commands, its files, page modes and when to use each, loaders, API routes, server actions, and the bundling and security rules that are easy to get wrong. It also writes a one-line `CLAUDE.md` (`@AGENTS.md`) so Claude Code reads the same file. Its examples are type-checked, built and served in the create-vura test suite.
- `vura <command> --help` prints that command's usage and flags instead of the global help. `vura --help` and every command's help come from one table, so they list the same flags.
- **A flag a `vura` command does not take now exits 1** and names it, before the command runs. `vura deploy --prodd` used to ignore the typo and deploy a preview. `--token=abc` is refused the same way, with a hint to write `--token abc`, because no command parses the `=` form.
- **Zod 4 schemas type-check.** `npm install zod` installs Zod 4, whose issue paths are typed `PropertyKey[]`, and `defineSchema`, `validate` and `validateTaskInput` refused them with a type error, leaving Zod 3 (which `npm audit` flags for GHSA-mrhx-c7xc-m3w5) as the only option that compiled. Both majors now fit, and a symbol path segment is reported as `Symbol(name)` instead of throwing.
- `vura dev` without Vite runs an API route's own `OPTIONS` export, as the Node server does, and answers `OPTIONS` on a route without one with 405 and `Allow`. It used to answer every `OPTIONS` request with an empty 204 before any route ran. With `THEN_CORS_ORIGIN` set, dev still answers preflights itself.
- `vura manifest` run in a folder with no `src/` warns on stderr that it found no project there, instead of printing an empty manifest as if the project had no routes. `--json` output on stdout is unchanged.
- **`vura dev` and the Vite plugin give a task the body you post, as the Node server does.** They unwrapped `body.input` from any object posted to `/__tasks/<name>`, so `{ input: 1, other: 2 }` ran with input `1` in dev and with the whole object in production. Only a platform dispatch (`X-Vura-Task-Id`) is unwrapped now, on all three. A local trigger or `enqueue()` payload that has its own `input` field now reaches the task whole in dev. All three read the request through `readTaskDispatch` from `@celsian/vura-core`.
- **The Vite plugin runs a platform task dispatch as the Node server does.** A POST to `/__tasks/<name>` with `X-Vura-Task-Id` now hands the task the wrapper's `runId` and replays its persisted `steps`; the plugin used to run every step again, with no `runId`. Off the platform, `step.waitForTask` now runs the child task in-process and answers its result, as `vura dev` and the Node server do, instead of enqueueing it and answering `{ ok: true }` with no result.
- `vura dev` and the Vite plugin check the task admin token (`THEN_TASK_SECRET`) in constant time, as the Node server does. Each compared it with `===`, which returns sooner the earlier a wrong token differs. The three now share `isTaskAdminRequestAuthorized` from `@celsian/vura-core`, and the global hooks file lookup (`findGlobalHooksFile`), which the build, `vura dev`, the Vite plugin and both adapters each carried a copy of.
- **Fixed:** in core's function entry (`dist/functions/`), an `onRequest` hook that answered, for example with a 401, was still followed by schema validation, and an invalid body or query replaced the hook's 401 with a validation 400 that names the schema's fields. An unauthenticated caller could read the schema that way. A hook's answer now ends the request there, as on the Node server, `vura dev`, Lambda and Cloudflare.
- **Catch-all params reach the route in core's function entry.** For `src/api/files/[...path].ts` and `/api/files/a/b`, the Node server, Lambda and Cloudflare gave `req.params` as `{ path: 'a/b' }` and the function entry in `dist/functions/` gave `{}`, for every catch-all route. It now gives the Node server's params. A malformed escape such as `%ZZ` in a matched segment is answered with the Node server's 400 (`MALFORMED_URI`) on the function entry, where the handler used to throw, and on Cloudflare, which used to pass the raw text through. The function entry and the Worker share `ROUTE_PARAMS_SOURCE` from `@celsian/vura-core`.
- **A repeated query key is an array on every target.** `?tag=a&tag=b` gave an API route `['a', 'b']` on the Node server, `'b'` in the function entry and on Cloudflare, and `'a,b'` on Lambda; standalone `vura dev` gave pages `'b'`. Every target now hands routes, pages and middleware the Node server's answer: one value for a key that appears once, every value in order for a repeated one, in an object with no prototype. Code that read a repeated key as a string on those targets must accept an array. `queryFromUrl` in `@celsian/vura-core` is the function they share.
- Errors that only a missing file should excuse are no longer swallowed: `vura dev` stops on a `.env` file it cannot read, and `vura build` stops when it cannot list `dist` to prune it, instead of carrying on without them. `vura admin` answers a failed env file write with 500 and the error instead of 400, and serves its dashboard on `/` and `/admin` paths only, not on any path that starts with `/admin`.
- **An API route's validation error has one shape on every target.** The function entry and the Lambda and Cloudflare handlers answered `{ error, code: 'VALIDATION_ERROR', details }` while the Node server and `vura dev` answered `{ error, message, statusCode, code: 'VALIDATION_FAILED', issues }`. All of them now answer the Node server's body, for the first failing part of the request. Clients that read `code: 'VALIDATION_ERROR'` or `details` from a serverless deployment must read `VALIDATION_FAILED` and `issues`.
- The docs site serves `/llms.txt` in the llmstxt.org format: a summary of Vura and a link to every docs page, and each page's Markdown source at `<page>.md` for agents to read without the site chrome.
- `build.splitting: true` in `vura.config` splits browser bundles into shared chunks. Code that more than one client or hybrid page uses, What Framework first among them, moves into content-hashed chunks under `dist/static/_then/pages/_chunks/`, and each page's HTML preloads the chunks it needs with `<link rel="modulepreload">`. On a 300-page benchmark app the client JavaScript in `dist/` drops from 7.46 MB to 0.45 MB, but a cold load of one hybrid page went from 1 to 26 JavaScript requests and its load event from 180 ms to 404 ms over the Node server's HTTP/1.1. So it is off by default: fewer total bytes across a visit, more requests on the first page, best behind HTTP/2. Split entries and chunks carry esbuild's 8-character hash and are served as `immutable`, like the 12-hex-digit names of an unsplit build.
- `create-vura`: the generated README's deploy section names real commands: `NODE_ENV=production node dist/server/entry.js` to self-host, and `vura login`, `vura projects create`, `vura build` and `vura deploy` (with `@celsian/vura-adapter-vura` installed) for the Vura Platform. It used to say `npx vura-platform deploy`, a binary that does not exist. With `--no-install`, the printed next steps now include the install command.
- `create-vura`: the scaffold's `/api/health` reports uptime with `Date.now()` instead of `process.uptime()`, so a new app passes `tsc --noEmit` with its own `tsconfig.json` (it has no Node type definitions). The response shape is unchanged.
- `create-vura` adds `typescript` and `@types/node` as dev dependencies, `"types": ["node"]` to the scaffold's `tsconfig.json` (TypeScript 6 no longer loads `@types` packages on its own), and an `npm run typecheck` script (`tsc --noEmit`). Docs samples that read `process.env`, such as the session secret in the auth guide, were type errors in a new app. Existing apps are unchanged; to match, run `npm install -D typescript @types/node` and add the same `types` entry.
- `api.bodyLimit` in `vura.config` sets the largest request body API routes accept on the Node server and in `vura dev`, answered with Celsian's 413 when exceeded (default unchanged: 1 MiB; `0` turns it off). An invalid value stops at config load. `createApiApp` and `startVuraServer` take the same `bodyLimit` option.
- **Fixed:** a `client` page under a layout with a `loader` crashed in the browser, because the layout's `useLoaderData()` returned `undefined` ("Something went wrong" in production, and the same in `vura dev`). Layout loaders of client pages now run at build time, as they do for static and hybrid pages, and their data is embedded in the shell for the browser entry. `vura dev` and the Vite plugin run them per request with the same context. Only layouts that export a `loader` are imported at build time.
- `@celsian/vura-core` requires Celsian `^0.7.0` (was `^0.6.6`), so apps get Celsian's 0.7 fixes. On the Node server a streamed response now sends its status and headers with its first chunk, so a page or API stream that fails before producing anything is answered with a 500 instead of a 200 that is cut off. Responses proxied from `fetch()` that Node decoded drop their stale `content-encoding` and `content-length`. Vura's own logger is unchanged; Celsian's JSON logger, which `createApiApp` turns off, now masks credential fields.
- **Fixed:** on Linux, `vura dev` stopped reloading for a file after the first time an editor saved it atomically (writing a temporary file and renaming it over the original, as JetBrains IDEs, Vim and others do). Later saves of that file were ignored until the dev server restarted. Node 20 and 22 emulate recursive `fs.watch` on Linux with one watcher per file, and that watcher stays on the replaced file. `vura dev` now watches each folder under `src/` instead, so every save is seen. macOS and Windows keep the native recursive watcher.
- **Fixed:** `vura dev` could publish a generation built from a half-written file. A save that truncates the file and then writes it reports the empty file first, and a rescan that read it in between reloaded the browser with that file empty: for `src/middleware.ts`, one generation served every request without middleware. A rescan that finds a file empty which had content now waits for the next change to it, up to 200 ms, before it builds. A file you really empty is still picked up after that wait.
- `vura dev` picks the same page as the production server when several match a URL. It used to take the first in directory order, so `src/pages/items/[id].tsx` answered `/items/item-03` even when `item-03.tsx` exists. Routes now rank concrete first, then dynamic, then catch-all, as What's router ranks production pages. The production server also no longer lets a streaming `[id]` page take a URL that a concrete page owns.
- **`vura manifest --json` prints only the manifest JSON**, so it can be piped to `jq` or parsed by an agent. It used to print the table first and the JSON after it. `vura manifest` without `--json` is unchanged.
- `vura teams`, `vura projects` and `vura deploy` say on stderr which token they use (`--token`, `VURA_TOKEN` or `~/.vura/credentials`) and which API they call, before the first request. A token left in the environment or from an old `vura login` was otherwise sent without a word.
- **TypeScript config works starting with Node 20.0.0.** Vura preserves each config helper's file URL and package resolution, including imports deferred until an adapter runs `buildEnd`. A config that fails to load or has an invalid setting such as a negative `api.bodyLimit` stops the command and names the file. On Node 20.0 through 20.5, commands with startup hooks require the Vura loader on the initial Node invocation so the CLI can run without replaying those hooks.
- The in-memory ISR cache honors `cache.maxEntries`. It previously kept the default capacity of 1,000 even when an app set a different limit.
- **Fixed:** `vura admin` answered a request that hit a malformed `package.json` or `dist/manifest.json` with no response and an unhandled rejection. It now answers 500 with the error and keeps serving. Missing files still read as absent; other file errors are no longer swallowed.
- **Fixed:** `vura dev` and `vura tasks run` left one file in `node_modules/.then-dev-cache` per module reload and never removed it. Each file is now deleted once Node has loaded it.
- A `vura` command that takes subcommands (`teams`, `projects`, `routes`, `runtime`, `tasks`) exits 1 and names them when none or an unknown one is given, before it loads or asks for a login. `vura teams` used to answer "Not authenticated", and `vura routes` printed "Unknown subcommand: vura routes" with nothing named.
- `vura` loads a command's code only when that command runs. `vura --help`, a command's `--help`, and an unknown command or flag load none of it: `vura --help` loads 6 modules instead of 234. `vura toString`, `vura constructor` and other names inherited from `Object.prototype` are now unknown commands that exit 1.
- `@celsian/vura-core/build` exports the functions `vura build` calls, without the server runtime that the package root also loads (Celsian, JWT verification, ISR). `vura build` imports it, so a project whose `vura.config` does not import the package root builds without loading about 140 modules.
- `@celsian/vura-core/config` exports `defineConfig` and the config types alone, and `create-vura` now writes `vura.config.js` with it. With the two changes above, `vura build` of a new app loads 93 modules instead of 246. An existing app gets the same by importing `defineConfig` from `@celsian/vura-core/config`; the package root import keeps working.
- **Every response carries default security headers**: `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin` and `X-Frame-Options: SAMEORIGIN`. That covers pages of every mode, `public/` and `/_then/` files, API routes, server actions, errors, redirects and the health and admin routes, on the Node server, in `vura dev`, in `dist/functions/`, and in the Cloudflare and Lambda adapters (Cloudflare also writes them to `assets/_headers`). A header the app sets itself always wins. `security: { headers: false }` in `vura.config` turns them off; `security: { headers: { 'x-frame-options': 'DENY', 'referrer-policy': false } }` changes or removes single ones and can add others. An app embedded in a frame on another origin needs `'x-frame-options': false`. Responses from an app wrapped with `createWorkerHandler` or `createLambdaHandler` get the defaults too; those take the setting as `{ security }` in a new optional second argument.
- The Node server writes an access log when asked: `VURA_ACCESS_LOG=1` (or `startVuraServer({ accessLog: true })`) logs one `request end` line per request through `getLogger()`, with the method, the path without its query string, the status, the duration and the client's `x-request-id` when it is plain. A client that disconnects first is logged as `499`. Off by default, as before.
- The Node server's static lookup makes fewer filesystem calls. Each static directory's real path is resolved once at start instead of on every request (a directory created after the server started is not served until it restarts), a candidate file is stat'ed before the symlink guard's realpath walk so a miss costs one call, and the precompressed copies of a file are looked up once per file version and re-checked with open and fstat. Per request, a brotli hit on a `public/` file makes 5 `node:fs` calls instead of 7 (1 `realpathSync` instead of 3), a prerendered page 5 instead of 9 (1 instead of 5), and a server-rendered page or a 404 that misses every static dir 2 to 3 stats instead of 4 to 5 `realpathSync` walks. The symlink guard and "a copy older than its file is ignored" are unchanged, and a copy deleted or replaced after start is noticed.
- **Fixed:** the Node server picked the brotli copy of a static file whatever the request's q-values said, so `Accept-Encoding: gzip;q=1, br;q=0.5` got brotli. It now sends the copy with the highest q-value among those that exist, brotli on a tie.
- **Files from `public/` now revalidate** (`Cache-Control: public, max-age=0, must-revalidate`) instead of being cached as `immutable` for a year, so an edited `robots.txt` or favicon is seen after a redeploy. Every static file the Node server sends carries a weak `ETag` (different per encoding) and `Last-Modified`, and a matching `If-None-Match` or `If-Modified-Since` gets a bodyless `304`, so the revalidation is cheap. Content-hashed `/_then/` bundles stay `immutable`. `static.publicCacheControl` in `vura.config` sets another policy for `public/`, checked at config load. The Lambda pages function now sends the same `Cache-Control` on the files it serves, which had none.
- `vura dev` serves `public/` with the production server's code: the same `Cache-Control` (it sent `no-cache`), `ETag`, `Last-Modified` and `304`. It also no longer serves a symlink in `public/` that points outside it, which the production server already refused.
- **Errors the runtime survives are reported instead of dropped.** An `onResponse` hook that throws in `dist/functions/`, a Lambda handler or a Cloudflare Worker is logged as `[vura] onResponse hook error` (as the Node server already did) and the hooks after it still run. A custom error page or global error handler that throws, an SSE `onClose` callback, a WebSocket message or close handler, a background `/__tasks` run that fails outside the task runner, and a best-effort child task that cannot be started in local dev are logged too. `vura build` stops with the error when `src/pages` or `src/api` exists but cannot be read, instead of building without its routes. `vura deploy` warns when `~/.vura/credentials` or `.vura/project.json` exists but cannot be read or parsed.
- `vura build` of an app whose `src/api/_hooks.ts` exports only some of the hooks no longer prints esbuild's "Import \"onError\" will always be undefined" warnings.
- **`readSession(request, { secret, cookieName? })` reads the verified `cookieSession` session in middleware, page and layout loaders, and actions.** It runs the same signature check as `cookieSession` and returns the session data, or `null` for a missing, forged, tampered, unsigned, oversized or wrongly signed cookie. Pages had no way to read the session before, so a guard could only test that a `vura_session` cookie was present, and `vura_session=forged` passed it. It works on the Node server, in `vura dev`, in `dist/functions/`, on Lambda and on Cloudflare. A loader that calls it reads `ctx.request`, so that render stays private and out of the ISR cache. The [auth reference](https://vura.io/reference/auth#protected-pages) now walks through a protected page end to end.
- `cookieSession` treats an incoming session cookie value over 4096 bytes, or a signed value that is not a JSON object, as a fresh session. No browser sends a cookie that large.
- `cookieSession` is typed: its hook takes `SessionRequest` and `SessionReply` (both exported), structural types that `CelsianRequest` and `CelsianReply` satisfy, instead of `any`. `validate` and `validateRequest` take the exported `ValidatableRequest`, which `CelsianRequest` and `VuraRequest` satisfy, so existing calls compile unchanged.
- **Fixed:** `validateRequest` threw `TypeError: Cannot set property body` when given a real `Request` (a `CelsianRequest`), because `body` is a getter with no setter. It now defines the validated body instead of assigning it.
- Middleware's `ctx.cookies`, `cookieSession`, `readSession` and the server-action CSRF check read cookies with one parser, the one Celsian uses. Two visible effects: when a request carries two cookies with the same name, middleware and the CSRF check now take the last one, as Celsian and `cookieSession` already did; and `ctx.cookies` no longer reports `__proto__`, `constructor` or `prototype` as cookies. A CSRF cookie must also have the shape Vura mints (64 hex digits), so a cookie whose percent-escapes do not decode is still refused.
- The Node server and `vura dev` send `.csv` files as `text/csv`, `.md` as `text/markdown` and `.gz` as `application/gzip` (they were `application/octet-stream`). The server now uses the same MIME table as `getMimeType` and `streamFile`.
- **Fixed:** an API route that exported `OPTIONS` or `HEAD` stopped the Node server from starting (`TypeError: app[registrar] is not a function`), because Celsian has no `app.options` or `app.head`. Routes are now registered through `app.route`, which takes every method.
- The public types carry the Vura name: `VuraConfig`, `VuraAdapter`, `VuraRequest`, `VuraReply`, `VuraHandler` and `VuraPluginOptions`, and the Vite plugin is `vuraPlugin`. The old names (`ThenConfig`, `ThenAdapter`, `ThenRequest`, `ThenReply`, `ThenHandler`, `ThenPluginOptions` and `thenPlugin`) stay exported as deprecated aliases of the same types and the same function, so existing apps and adapters compile unchanged and editors mark the old names as deprecated. The Vite plugin's default export is unchanged. Log lines from `vura build`, build-time rendering and the Vite plugin that began with `[then]` now begin with `[vura]`, like every other line.
- **Fixed:** `@celsian/vura-adapter-vura` told a build with no login to run `then login`, and one with no linked project to run `then link`. Neither command exists. It now says `vura login`, and to set `VURA_PROJECT_ID` or run `vura projects create <name>`.
- Pages can set `lang` and `dir` on `export const page` to change `<html lang>` and `<html dir>`. The default is still `lang="en"`.

## 0.10.0 - 2026-12-06

Upgrade all nine Vura JavaScript packages together. What Framework, core, compiler and ISR move to the 0.15 family. Rebuild your app and update moved imports such as `useFetch` from `what-framework/data`.

- **Persistent ISR starts cold.** Drain older instances and purge shared CDN entries before routing traffic to the upgrade. Filesystem and Redis stores use a new `vura-isr-v2` namespace. For rollback, give the older runtime an empty, isolated directory, Redis logical database or dedicated instance and disable shared ISR on personalized routes. Before rolling forward again, empty or isolate any stale v2 store and purge affected CDN entries.
- **Request-sensitive loaders render per request.** Reading `ctx.request` in a page or layout loader makes the render private, including for explicitly varied requests. Public loaders using keyed params and query data remain eligible for ISR hits.
- **Node HTTP middleware makes matched responses private**, including static assets, API responses and redirects. Matcherless middleware covers all application HTTP paths, including public assets. Narrow the matcher where shared caching is intended. WebSocket upgrades follow the separate hot-route handshake and require application authorization.
- **WebSocket consumers require ws 8.23.1 or later in the 8.x line.** The previous optional peer ranges admitted affected versions, and hot production artifacts pinned 8.18.0. Refresh app locks, rebuild and reinstall the emitted production dependencies. Apps without WebSocket routes can continue to omit the optional peer. [Upstream advisory](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)
- Generated Lambda handlers preserve content-encoded response bytes through API Gateway base64 serialization.

## 0.9.0 - 2026-10-13

All nine JavaScript packages move to 0.9.0 together. This release fixes a
cache-privacy defect, makes local development and generated deployment
artifacts match the production runtime, and changes the default `create-vura`
scaffold. It contains five behaviour changes; read **Upgrading** first.

### Upgrading: behaviour changes

- **Clear private ISR caches.** Before 0.9.0, a page's `vary` declaration was
  dropped when routes were mapped for the ISR engine, so a `revalidate` page
  that varied by cookie or header could store one visitor's render under a
  shared key and serve it to another. On upgrade, clear or isolate any
  persistent ISR store (Redis, filesystem, KV) that held entries for such
  pages. Old shared entries cannot be split back into per-visitor variants.
  In-memory stores reset on restart.
- **Cloudflare and Lambda refuse middleware and server actions.** A build for
  `@celsian/vura-adapter-cloudflare` or `@celsian/vura-adapter-lambda` now fails
  before writing adapter output when the app has `src/middleware.ts` or server
  actions. These adapters never executed either; the build used to succeed and
  ship an app whose middleware silently did not run. Deploy such apps to Node
  or Vura, or remove the middleware/actions for these targets.
- **Named catch-all params use their name everywhere.** For
  `src/pages/docs/[...rest].tsx`, the matched value is `params.rest` in `vura
  dev`, the optional Vite runtime, streaming pages and the Cloudflare worker,
  as it already was for buffered Node pages. Code that read `params['*']` for a
  named catch-all must read `params.rest`. Anonymous wildcards keep `*`.
- **Standalone `vura dev` reloads the browser.** Without Vite, `vura dev` now
  watches `src/` and reloads open pages after each successful rebuild. This is
  a full-page reload, so browser state resets; a broken edit keeps the last
  working generation running until it is fixed.
- **`create-vura` scaffolds a free-tier app by default.** `npm create vura`
  emits static and client pages plus two serverless Functions (`/api/health`,
  `/api/hello`), with no hot route and no task, so a fresh project deploys
  without paid compute. `--hot` adds the WebSocket chat route and `ws`;
  `--tasks` adds the cleanup task. The scaffold writes a `README.md` that
  explains both opt-ins.

### Fixed

- ISR `vary` declarations (`cookie:<name>`, `authorization`, header names) reach
  the cache engine. Varied entries stay separate at the origin and are sent
  with `Cache-Control: private, no-store` plus `Vary`. Unsupported declarations
  bypass the cache rather than sharing a render.
- Authored dotted page names (`guide.v1.tsx`) and dotted catch-all values
  (`/docs/readme.md`) render in `vura dev` and the Vite runtime instead of being
  treated as missing files. In the Vite runtime, an existing `public/` file
  still wins over a dynamic page for GET and HEAD.
- Cloudflare route modules and Lambda SAM logical IDs no longer collide when two
  scanner paths sanitize to the same name; each route keeps its own handler.
- The optional Vite runtime matches native Vura for rendering, layouts, loaders,
  hooks, streaming, middleware and actions. It refuses HTTP requests for
  private source files, revokes deleted actions and refreshes shared imports.
- Tasks without an input schema build without a misleading missing-export
  warning.
- Route-scanner parsing no longer backtracks polynomially on adversarial file
  names or source text.
- The build-matrix benchmark's documented first run resolves its own
  dependencies.

### Documentation

- Page middleware does not authenticate server actions. Middleware skips
  `/__vura/`, so every protected action must authenticate its caller itself,
  or the logic belongs in an authenticated API route.
- New cache-variant guidance in the page-modes reference.

### Dependencies

- Raises the dependency floors to What Framework `^0.13.11` and CelsianJS
  `^0.6.6` across the framework packages and the scaffold. Celsian 0.6.6 merges
  reply headers into a raw `Response`, so session cookies set through the
  auth proxy now survive a raw-Response return on Node.
- Root overrides lift `sharp`, `undici`, `source-map-js` and `js-yaml` to
  patched versions; `pnpm audit:all` reports no known vulnerabilities.

### Packaging

- The `create-vura` tarball ceiling moves from 10,000 to 11,500 bytes, the CLI
  from 58,000 to 60,200 and the Vite plugin from 16,000 to 19,500, each with a
  measured ledger entry in `CLAIMS.md`.

## 0.8.3 - 2026-09-07

All nine JavaScript packages are published and verified from the npm registry.
The [verified publication](https://depot.dev/orgs/wbjkqlz33v/workflows/5fd1l901qr?repo=CelsianJs%2Fvura)
used repaired publishing tooling while preserving the immutable tag's package
inputs at `b31081ad06d06eb2b2e06621f9150efe6684fa66`. This Depot publication does
not include npm provenance attestations.

### Dependencies and tested baseline

- Tracks the independently published What Framework 0.13.8 and CelsianJS 0.6.3
  baselines across the framework packages,
  scaffolder metadata, examples, docs-site build, and lockfiles.

### Node manifest readers

- Node builds and direct server-entry generation validate manifests before
  creating output or bundling. Core manifest types use the canonical contract.
- Compatible unversioned manifests remain supported; schedules on non-task
  routes are rejected instead of silently ignored.

These reader changes landed after the immutable v0.8.2 tag and are included in
version 0.8.3. Versioned manifest emission remains unchanged.

## 0.8.2 - 2026-09-07

### Versioned manifest contract foundation

- Added `@celsian/vura-contract`, a dependency-free package with the existing
  manifest DTOs, a v1 schema, explicit legacy parsing, required-feature
  derivation, and target-capability refusal diagnostics.
- Rejects unknown schema versions/features, underdeclared requirements, and
  contradictory resolved workload/compute metadata. Compatible legacy metadata
  is preserved, including middleware, actions, nested layouts and loader flags.
- Release verification installs the contract alone, checks its zero-transitive-
  dependency tree and strict declarations without Node/DOM types, then verifies
  it alongside the other eight packed packages.

This release is the reader-contract foundation, not a producer or deployment
cutover. Existing builds still emit unversioned manifests; no current deployment
reader or adapter is changed to enforce the new evaluator. Roll out compatible
readers before emitting v1 manifests or imposing a new-admission cutoff.
Capability declarations describe requirements, not proof of provider support.

All nine packages are published and the tag-driven registry consumer smoke
passed. See the [release workflow](https://depot.dev/orgs/wbjkqlz33v/workflows/6cghtwdq5m?repo=CelsianJs%2Fvura).
The immutable tag targets `20974a652eaa1ee18e774670eb2b2026abd9c4d1`.
This Depot publication does not include npm provenance attestations.

## 0.8.1 - 2026-09-06

Publication is complete only when the evidence requirements in `RELEASING.md`
and the tag-driven release succeed. A source merge alone is not publication.

### Fixed

- Streaming pages send `Cache-Control: private, no-store`, including loader
  errors and redirects. HEAD follows the same cache policy without rendering
  a body or populating ISR. Repeated query parameters retain their order and
  all values in both streaming and buffered loader contexts.
- Malformed percent-encoded action CSRF cookies produce a 403 response rather
  than an uncaught decoding error. Server-action imports fail closed before
  browser bundling can expose their implementations.
- Runtime-split fixes, strict loader-data serialization, stale build-output
  cleanup, and consistent response-hook/logger behavior are included from the
  post-0.8.0 hardening work.
- Scaffold next-step POSIX commands correctly handle paths with spaces,
  apostrophes, and leading dashes. Self-host audit requests use explicit IPv4
  loopback addresses rather than ambiguous `localhost` resolution.

### Adapter and deployment improvements

- Cloudflare and Lambda adapters support server-rendered pages, global API
  hooks, cookie sessions, and pure streaming helpers. Middleware and server
  actions remain unsupported on these adapters; authorization must be enforced
  in the handler or loader that accesses protected data.
- Railway's self-host guide now has an executable CI check. Documentation URL
  redirects and the docs-site dependency lockfile are corrected, and package
  size budgets run on pull requests as well as release builds.
- Mobile documentation navigation works without JavaScript; wide capability
  tables scroll within the page and remain keyboard accessible. Deployment and
  task documentation, including exported API comments, now qualify private-beta
  access, runtime installation, adapter limitations, checkpoint replay, and
  idempotency requirements for external side effects.

### Dependencies and upgrade notes

- Require independently published What Framework 0.13.6 and CelsianJS 0.6.2.
  These releases fix reactive subscription/disposal behavior, query-cache key
  identity, Node stream cancellation/backpressure, and SSE framing. Vura's
  scaffold and examples use the same released upstream baseline.
- What 0.13.6 also hardens its standalone full-stack scaffolder. Updating runtime
  dependencies does not rewrite an existing What-generated `server.js`; follow
  the upstream migration notes for those applications.
- Clear, rebuild, or isolate existing persistent ISR and response-cache entries
  during upgrade. Entries created using older repeated-query normalization or
  truncated key identity cannot have their original identity reconstructed.
  Hashed Celsian cache invalidation reads stored key metadata and may add KV
  reads; ordinary short-key cache hits do not add a metadata lookup.

## 0.8.0 - 2026-08-28

### Added

- **Streaming SSR: `export const page = { streaming: true }`.** A streamed page
  sends its `<head>` and everything above the first `<Suspense>` boundary before
  the body has finished rendering, so the browser starts fetching stylesheets
  and scripts while the server is still waiting on data.

  ```tsx
  export const page = { mode: 'server', streaming: true };

  export default function Dashboard() {
    return (
      <main>
        <h1>Dashboard</h1>
        <Suspense fallback={<p>Loading...</p>}>
          <Revenue />
        </Suspense>
      </main>
    );
  }
  ```

  The loader chain still runs to completion before the first byte, so
  `throw ctx.notFound()` and `throw ctx.redirect(...)` still choose a real
  status. Layouts, `useLoaderData`, the serialized payload and hydration are
  unchanged. The one exclusion is ISR: a response the server is still producing
  cannot be stored or revalidated, so a streamed page skips the cache.

  `vura dev` serves streamed pages through the same code path as a build.

  Requires `what-framework` 0.13.4 (see Changed).

### Changed

- **`@celsian/core` and `@celsian/jwt` now require `^0.6.1`** (was `^0.5.2`).
  0.6 fixes plugin hooks never running for an un-prefixed `app.register()`,
  adds a durable task queue, and validates a bare `schema.response`. Two of its
  changes reach Vura's own contract and are described below.

- **After a query schema runs, `req.query` holds the validated output.** It used
  to keep the raw strings from the URL, with the coerced values only on
  `req.parsedQuery`. Reading the ergonomic property therefore handed back input
  that had skipped the schema you declared: `req.query.page` was the
  attacker-controlled string even on a route that validated `page` as a positive
  integer. `req.parsedQuery` is unchanged and is still the explicitly-typed
  alias. Routes that declare no query schema are unaffected — `req.query` there
  is the raw strings, as always. This follows Celsian 0.6.0, and Vura's own
  runtimes (the Node server, the Lambda adapter and the Cloudflare adapter) were
  changed to match so every runtime behaves the same way.

- **`what-framework` and `what-isr` now require `^0.13.4`** (was `^0.13.2`).
  0.13.4 fixes a resolve-pass bug that could render one `<Suspense>` boundary's
  data inside another, which streaming depends on.

- **Server pages and layouts are bundled once instead of twice.** The CLI
  bundled every `server` and `hybrid` page and every layout into
  `dist/server/pages/`, and then core's builder ran over the same inputs and
  overwrote every one of those files. The output was byte-identical, so the
  CLI's copy bought nothing but a second esbuild pass per page and per layout on
  every build, and a second copy of the resolve configuration to keep in sync
  with core's. The `useSignal` bug in 0.7.0 shipped through exactly that kind of
  duplicate: one copy was fixed and the other was not.

### Fixed

- **A `throw notFound()` from an API route is a 404 again.** Celsian 0.6 stopped
  reading a bare `error.statusCode` when deciding a status, deliberately: a
  database driver error that happens to carry `statusCode: 400` must not be able
  to pick its own HTTP status and skip the sanitisation that keeps its message
  off the wire. Vura's `HttpError` is a different class from Celsian's, so it
  was landing on that path and every deliberate 404, 403 or 409 thrown from an
  API route was flattened into a 500.

  Vura now decides the status of its own errors instead of relying on the host
  framework to infer one. `HttpError` carries a `Symbol.for('vura.http-error')`
  brand and a new `isHttpError()` recognises it — a brand rather than
  `instanceof`, because each server bundle inlines its own copy of core, so an
  error thrown by `dist/server/api/x.js` is not an instance of the class the
  code formatting it closes over. Errors Vura did not construct are untouched
  and still take Celsian's sanitised 500 path.

  `formatErrorResponse()` gained the same brand check, which fixes the same
  silent flattening on any path that formats an error from another bundle.

- **A library error could pick its own HTTP status in a serverless function.**
  The generated serverless entry, the Lambda adapter and the Cloudflare adapter
  all took any `error.statusCode` at face value. A database driver error that
  carries `statusCode: 400` therefore chose a 400, and because the sanitisation
  in those runtimes only applies to a 500, its message went out with it — a
  connection string on the wire. This is the hole Celsian closed in 0.6 and the
  reason a deliberate `notFound()` needed the brand above; all three runtimes
  now gate on it too, so every runtime agrees on which errors may choose a
  status. Vura's own `HttpError` (and everything from `notFound()`,
  `forbidden()` and the other factories) is unaffected.

- **`vura build` shipped every bundle it had ever built.** Client and hybrid
  page bundles carry a content hash in the filename, so editing a page emits a
  new name and orphans the old one. Nothing removed the orphans, so
  `dist/static/_then/pages` grew with every incremental build and the dead
  copies were deployed along with the live ones. The build now prunes bundles it
  did not emit, after writing the new ones so a failed build still leaves the
  previous ones intact.

- **`vura admin --port 0` refused every request it served.** The dashboard's
  same-origin allowlist was built from the *requested* port, so it held
  `localhost:0` while the browser sent the port the server had actually bound.
  Every API call came back 403 with a valid token in hand, which made the whole
  dashboard non-functional on an OS-assigned port. The allowlist now uses the
  bound port. The origin and token checks themselves are unchanged: a request
  with no token, or with a spoofed `Host`, is still refused.

- **The `vura admin` banner box never lined up.** Its four content lines were
  padded to four different widths inside a 41-wide box, so it only looked square
  when the port happened to be four digits. Every line is now padded to one
  width, and the URL reports the bound port rather than the requested one.

- **`vura dev --port 0` printed a URL nobody could open.** The startup banner
  echoed the requested port rather than the one the server actually bound, so
  `--port 0` ("pick a free port") advertised `http://127.0.0.1:0`. It now reports
  the bound port, which is also what tells you which port you got when the one
  you asked for was taken.

- **A visitor navigating away mid-stream was logged as a render failure.**
  Closing a tab or hitting stop during a streamed response made the enqueue that
  followed throw `ERR_INVALID_STATE`, which was reported as
  "stream render failed mid-document" with a stack trace. The most common
  interruption there is was burying the real render failures the message exists
  to surface. A lost reader is now treated as a disconnect and ends the render
  quietly.

## 0.7.0 - 2026-08-25

Two features and one bug that had been quietly breaking builds.

`src/middleware.ts` runs before a request reaches anything. `src/actions/` holds
functions the browser can call by importing them. And `useSignal()`, a hook
almost every What page reaches for, could not be used in a `static` or `hybrid`
page at all: the build failed outright.

### Added

- **Page middleware: `src/middleware.ts`.** One function, run before static
  files, API routes and pages alike. Return a `Response` and it is the answer;
  return nothing and the request carries on with `ctx.headers` merged onto
  whatever the route produces.

  ```ts
  export const config = { matcher: ['/dashboard/:path*'] };

  export default function middleware(ctx: MiddlewareContext) {
    ctx.headers.set('x-request-id', crypto.randomUUID());
    if (!ctx.cookies.get('session')) return ctx.redirect('/login');
  }
  ```

  `config.matcher` supports exact paths, named segments (`/team/:id`), named
  catch-alls (`/dashboard/:path*`) and anonymous ones (`/assets/*`).
  `/__vura/*` and `/__tasks` are never matched, so a project's auth guard
  cannot 401 its own cache purges.

  Vura had lifecycle hooks before this, and they ran for API routes **only**.
  An `onRequest` in `src/api/_hooks.ts` fires for `/api/hello` and does not fire
  for a page. So the most ordinary requirement there is, keeping an
  unauthenticated visitor away from `/dashboard` before it renders, had nowhere
  to live.

- **Server actions: `src/actions/`.** Every named function a file there exports
  is callable from client code by importing it. No endpoint to write, no fetch
  to hand-roll, and the import is type-checked against the real function.

  ```ts
  // src/actions/todos.ts
  export async function addTodo(text: string) {
    return db.todos.insert({ text });
  }
  ```
  ```tsx
  import { addTodo } from '../actions/todos';
  await addTodo('milk');
  ```

  The browser never receives the module. An import that lands in `src/actions/`
  is answered at the bundler's resolve step, so the file is never opened for a
  browser bundle and nothing inside one (a connection string, an API key, a
  `node:fs` import) can reach the client through any path.

  Ids are derived from the file path and the export name (`todos#addTodo`), so
  they are stable across builds and readable in a network tab. The endpoint is
  same-origin only, requires a JSON content type, and carries a CSRF token
  checked against an `HttpOnly` cookie that uses the `__Host-` prefix over
  HTTPS. Throwing an `HttpError` from an action gives the caller that status;
  any other error is logged server-side and returns a generic 500.

  Not yet available on the Cloudflare or Lambda adapters, which bundle API
  routes only. Same caveat as middleware, and both are documented.

### Fixed

- **`useSignal()` threw in every `static` and `hybrid` page.** The build failed
  with `[what] useSignal() can only be called inside a component function`.

  The CLI's resolve plugin answers `onResolve` for `what-framework`, and an
  `onResolve` that returns a path beats esbuild's `external` list. The
  build-time page loader set both, so the page module inlined its own copy of
  what-core while `renderToString` ran from the installed one, and the two
  disagreed about which component was rendering. Loaders escaped it only
  because `@celsian/vura-core` is not intercepted, which is how 0.6.1 shipped
  working loaders sitting on top of a renderer that could not run a hook.

  Nothing caught it because every hybrid and client fixture in the audit suite
  holds state in a module-level `signal()`, which needs no component context at
  all. There is now a page per rendered mode built around `useSignal`.

- **Loaders did not work in `vura dev`.** Every page with a `loader` returned
  500 in dev, on 0.6.0 and 0.6.1, while the built server ran them correctly.
  The dev server carried its own copy of the page-render logic and it had
  drifted: it knew `getServerData` and not `loader`, and called the component
  directly instead of through `h()`, the exact defect 0.6.0 fixed on the
  server path. Dev now renders through `createVuraRenderRoute()`, the same
  function the server entry uses.

- **Build-time render errors named no page.** A component throwing during
  prerender reported only its own message: no file, no route, no stack, for a
  project that might have fifty pages. Errors are now prefixed with the file
  and the route.

### Changed

- **Layouts now apply to build-time pages.** A `static`, `hybrid` or `client`
  page previously rendered without its layout chain, and its loader payload
  held only the page segment; 0.6.1 documented that as a limitation. It now
  renders the chain exactly as a `server` page does, and a hybrid page's
  browser entry rebuilds the same chain from the serialized payload so
  hydration walks the tree that is actually in the document.

  **This changes the output of an existing project** that has a layout file in
  a build-time page's directory: that page was rendered unwrapped and will now
  be wrapped. That is the behaviour the docs always described.

- Server-side bundles keep `what-framework` external, so a built application
  holds one copy of the framework per process rather than one per page bundle.

- `@celsian/vura-core`'s tracked tarball ceiling moves 158 KB to 182 KB, and
  the CLI's 54 KB to 56 KB.

## 0.6.1 - 2026-08-25

The loaders 0.6.0 introduced did not work in a built application. They worked in
the 25 tests that shipped with them, all of which imported the loader runtime
directly, and in none of the four ways a real project reaches it. This release
is that gap closed, plus the gate that would have caught it: a suite that builds
and boots a real project and drives the whole path through HTTP.

### Added

- **`@celsian/vura-core/client`, a browser-safe export surface.** The package
  root reaches `node:fs`, `node:crypto` and `node:http`, so a `client` or
  `hybrid` page that imported `useLoaderData` from it could not be bundled for a
  browser at all. The new subpath carries the pure exports, and the CLI
  redirects a bare `@celsian/vura-core` import to it when bundling for the
  browser, so the documented import path works in a page that runs on both
  sides.

### Fixed

- **`useLoaderData` was unreachable from a server page.** A bare
  `@celsian/vura-core` import inside a bundled server module resolves to a
  runtime allowlist, and that allowlist was copy-pasted into three files with
  0.6.0 adding the accessor to none of them. Every page using the feature failed
  the build with `No matching export in "vura-core-runtime-shim"`. There is now
  one list, in `packages/core/src/runtime-shim.ts`, imported by core's builder
  and by both adapters.
- **`useLoaderData()` inside a layout found no data in a built app.** Every page
  and layout is bundled separately, each bundle inlines its own copy of the
  loader runtime, and the server entry inlines all of them, so a module-scoped
  context object meant the provider and the consumer were reading two different
  contexts. The context is now a process singleton, so copy count stops
  mattering.
- **A hybrid page lost its loader data on hydrate.** The server rendered with the
  data and serialized the payload, and the generated client entry then booted
  the component with no provider around it. It now re-opens the same scope from
  that payload, and still boots the bare component when a page has no loader so
  the missing-loader error keeps naming the real problem.
- **`dist/package.json` never declared `what-framework` in a real install.** The
  version was read with `require('what-framework/package.json')`; that package's
  `exports` map does not list `./package.json`, so Node refused the subpath, the
  version came back null, and a container built from that manifest could not
  resolve `what-framework/server`. It now reads the installed manifest off disk.
- **Build-time page modules inlined their own copy of the framework.** A
  `static`, `hybrid` or `client` page is imported into the CLI's own process and
  rendered by core's `renderToString`; a second inlined copy gives it a second
  "currently rendering component" and its own context registry, so every hook
  the page calls reads a registry the renderer never wrote to. These bundles now
  keep `what-framework` and `@celsian/vura-core` external, and are written to a
  real file rather than imported as a `data:` URL, which cannot resolve bare
  specifiers.

### Documentation

- `/reference/data-fetching` now states that **layouts apply to `server`-mode
  pages**. A page rendered at build time is rendered without its layout chain
  today, and a layout sitting in a directory of build-time pages is silently
  skipped. Documented rather than changed, because making build-time pages
  render their layouts also changes what a hybrid page must hydrate.

### Internal

- **`tests/self-host-audit/loaders.test.ts`.** Scaffolds a project, installs the
  packed tarballs, runs `vura build`, boots `dist/server/entry.js` and asserts
  the loader path over HTTP: a three-segment chain rendering every segment,
  start stamps within 60 ms across three 120 ms loaders (parallel, not
  sequential), `notFound` producing a 404 and `redirect` a 302 with a `Location`,
  a build-time loader in the prerendered HTML, the hydration payload and its
  client bundle, no `node:` imports in that bundle, and the pinned container
  dependency. Every assertion in it fails against 0.6.0.
- Two unit tests pin the process-singleton invariant without a build, by
  importing the loader module twice under different specifiers.
- The what-framework version-pin test used a fixture package with no `exports`
  map, so it passed on a resolution strategy that cannot work in any real
  install. The fixture now carries a realistic one.
- Tracked tarball limits move: `@celsian/vura-core` 150 KB to 158 KB,
  `@celsian/vura-cli` 50 KB to 54 KB.

## 0.6.0 - 2026-08-25

### Added

- **Server-side data fetching for pages: `loader` + `useLoaderData` (RFC 0001).** A page or layout exports a `loader`; it runs on the server before the component renders, and the component reads the result with `useLoaderData<typeof loader>()`. The data is already in the HTML the browser receives, so there is no loading state, no request waterfall, and no client round trip. This closes Vura's top gap against Next.js.

  ```tsx
  export const page = { mode: 'server' };

  export async function loader(ctx: LoaderContext) {
    const post = await db.post.find(ctx.params.id);
    if (!post) throw ctx.notFound();
    return { post };
  }

  export default function Post() {
    const { post } = useLoaderData<typeof loader>();
    return <article><h1>{post.title}</h1></article>;
  }
  ```

  - **Layered loaders.** Every segment of the matched layout chain can have its own loader, and each component reads its own segment's data with nothing prop-drilled. Loaders in a chain run in parallel, so nesting costs no latency.
  - **`ctx.notFound()` and `ctx.redirect()`** return the error for you to throw, so the throw is visible at the call site. A 404 or a redirect is control flow and never looks like a 500.
  - **The result is serialized** into `<script id="__VURA_LOADER__" type="application/json">`, written outside `<div id="app">` so it never participates in hydration. A hybrid page's islands start from the server's data instead of re-fetching it.
  - **Build-time loaders** for `static` and `hybrid` pages: same code, resolved once during `vura build`. `ctx.request` is absent there.

  Loaders are route-level rather than component-level because What's `renderToString` is synchronous: there is nowhere inside the component tree to await. Streaming is the RFC's phase 2 and is not in this release.

### Changed

- **`getServerData` is deprecated in favour of `loader`.** It keeps working, still spreads its result into the component's props, and is now an alias for the same machinery, so its data is also readable through `useLoaderData()`. A page can migrate one line at a time. When a page exports both, `loader` wins. `getServerData` will start printing a deprecation notice in a later minor and will not be removed before the next major.
- **Requires what-framework 0.13.2 or newer.** 0.13.2 fixed a revalidation registry that was not process-wide, which made every ISR purge from an API route a silent no-op in a Vura build.

### Fixed

- **Page components were invoked outside a component context.** `mod.default(props)` was called directly, so every What hook inside a Vura page had nothing to read. Components now go through `h()`.
- **Vura's JSX runtime built vnodes What could not read.** It emitted `{ type, ... }` where What's vnode is `{ tag, ... }`, so every page built through it server-rendered `<undefined>…</undefined>` with no error and no warning. It now re-exports What's runtime, with a parity test asserting node-for-node equality.
- **`dist/package.json` was only written for projects with hot routes.** Route bundles keep `what-framework` external, so a serverless-or-static project produced a container image that started and died on the first API request with `ERR_MODULE_NOT_FOUND`. It is now written on every build, with `what-framework` pinned to the version the project resolved rather than a range.
- **Page mode inference overrode an explicit `mode: 'static'`.** It could not tell "defaulted to static" from "the author wrote static", so a deliberately static page with a server-data export was silently promoted to server rendering and lost its prerendered HTML.
- **`buildProject()` resolved paths against the caller's cwd.** The three esbuild invocations now anchor to `projectRoot`, which is the whole reason the function takes it.

### Internal

- `@celsian/vura-core`'s tracked tarball limit moves from 138 KB to 150 KB. The loader runtime is about 8 KB packed, and the gate exists to catch drift, not to block a feature that is the reason for the release.
- The self-host audit scaffold pinned `what-framework: ^0.11.1` as a literal, so it spent the 0.12 and 0.13 cycles proving Vura works on a version Vura had stopped shipping against. It now reads the range `@celsian/vura-core` declares.

## 0.5.14 - 2026-07-16

- Fail closed before upload when `dist/manifest.json` is missing, malformed, or structurally invalid.
- Package full project context for canonical Dedicated routes and tasks, WebSockets, and legacy persistent-runtime markers while keeping 1–12 GB Function deploys lean.
- Keep managed-provider implementation details out of streamed logs, upload failures, and terminal deployment errors.
- Report explicitly selected Function memory accurately in `vura routes inspect` and document that managed server/hybrid pages use Dedicated compute.
- Raise the managed adapter tarball ceiling from 12 KB to 15 KB for the new fail-closed validation and redaction paths.

## 0.5.13 - 2026-07-16

- Preserve dynamic route parameters in generated Function bundles.
- Keep schema validation plus global and route lifecycle hooks on Function compute.
- Make subcommand help side-effect free, including `vura deploy --help`.
- Extend deploy monitoring to about 20 minutes, honor API retry windows, and keep provider internals out of streamed logs.

## 0.5.12 - 2026-07-16

### Two-tier managed compute

- Removes the 128 MiB Edge endpoint class from route configuration and runtime guidance; historical Edge manifests safely fall back to a 1 GiB Function.
- Keeps scale-to-zero Functions at provider-neutral 1/4/6/8/12 GiB profiles and persistent Dedicated compute for WebSockets, stateful work, and latency-sensitive endpoints.
- Adds provider-neutral Dedicated `nano`, `small`, `medium`, `large`, `xlarge`, `2xlarge`, and `4xlarge` profiles while preserving explicit memory/CPU sizing.
- Keeps the JavaScript and native Rust scanners aligned on validation and normalization.

## 0.5.11 - 2026-07-16

### Function task execution

- Adds an opt-in synchronous task-admin mode for scale-to-zero Function runtimes, returning the canonical task result envelope on the invocation request.
- Preserves Dedicated task execution as an asynchronous `202` job with authenticated status polling.
- Covers synchronous success and failure plus the unchanged Dedicated contract with runtime integration tests.

## 0.5.10 - 2026-07-16

### Managed Dedicated deploys

- Packages `dist/`, `package.json`, and `node_modules/` as the managed runtime context when a manifest contains Dedicated API routes or server/hybrid pages.
- Keeps static and Function-only deploy artifacts dist-only, avoiding unnecessary dependency uploads.
- Adds CLI preflight errors for missing project context or dependencies, materializes safe in-project dependency links for npm/pnpm/Yarn portability, and rejects links outside the project.

## 0.5.9 - 2026-07-16

### Release reliability

- Ships the 0.5.8 compute-placement and compiler-safety release after making the HTTP middleware regression suite independent of Fetch's forbidden-port policy.
- Keeps Node 20 and Node 22 package verification deterministic when the OS assigns any available loopback port.

## 0.5.8 - 2026-07-16

### Compute placement and compiler safety

- **Explicit Function and Dedicated intent.** Route manifests preserve the requested compute class and memory profile so the platform can route stateless endpoints to 1–12 GB Function compute and persistent/WebSocket endpoints to Dedicated machines.
- **Fail-closed route configuration.** Identifier-valued `mode`, `revalidate`, and `tags`, bare modes, regex lookalikes, unknown route kinds/classes, and invalid CPU values are rejected instead of being guessed into a deployable manifest.
- **JavaScript/native parity.** Shared hostile fixtures keep the TypeScript and Rust scanners aligned on accepted and rejected syntax.
- **CLI placement guidance.** Runtime inspection explains Function, Dedicated, and Edge-request intent before deployment, including why Edge remains a platform-reviewed admission request.

### Verified

- Node 20 and 22: 782 tests plus packed package/scaffold/CLI/adapter smokes.
- Native packed smoke on Node 20 and 22, strict Clippy, docs build, lint, size gates, and publish verification.

## 0.5.7 - 2026-07-11

### Fixes

- **Docs-site landing restyled** — the landing rewrite had shipped without CSS
  for its sections (hero, one-line-change compare, ladder, pillars, license);
  vura.io and platform deploys of the docs site rendered unstyled. (#71)
- **Build warning for HTML-string pages** — `renderStaticPages` now warns when
  a page component returns a raw HTML string, which `renderToString` escapes
  to literal text. Return JSX / `h()` nodes instead. (#71)
- **`vura deploy` URL print** — the adapter and CLI prepended `https://` to a
  deployment URL that already includes it, printing `https://https://…`.
  Normalized once in `deployToVura`. (#72)

## 0.5.6 - 2026-07-11

### Tasks: `ctx.step` durable execution — memoized steps, waitpoints, suspend/resume

Phase 2 of Vura Tasks adds durable execution over HTTP re-invocation
(Inngest-shaped: step memoization + suspend/resume, no CRIU). Task handlers now
receive a `step` object on their context (additive — handlers that only read
`{ attempt, input }` are unchanged):

- **`step.run(key, fn)`** — runs `fn` exactly once per run, memoized under
  `key`. On a replay dispatch the recorded output is returned without re-running
  `fn`, so side effects belong inside `step.run` (the bare handler body re-runs
  top-to-bottom on every replay).
- **`step.enqueue(key, task, payload?, opts?)`** — memoized enqueue via the
  Phase-1 `enqueue()` client; returns `{ runId }`.
- **`step.waitForTask(key, task, payload?, opts?)`** — "triggerAndWait":
  suspends the run on a `RUN` waitpoint (the platform enqueues and links the
  child — never enqueued framework-side, so replays don't double-enqueue); on
  resume returns the child's `{ ok, result?, error? }` (a child failure is
  returned, never thrown).
- **`step.sleep(key, seconds)` / `step.sleepUntil(key, date)`** — `DATETIME`
  waitpoint.
- **`step.waitForToken(key, { timeoutSeconds? })`** — `TOKEN` waitpoint; resolves
  to the completion `{ payload }` or `{ timedOut: true }`.
- **Determinism guard.** Reusing a step key within one invocation throws a clear
  error naming the key.
- **Suspension mechanics.** A wait throws an internal `SuspendSignal` caught by
  the executor: it consumes **no** retry attempt and is **not** a failure. The
  run envelope gains `suspended: { stepKey, waitpoint }` and `steps` (only the
  steps newly completed this invocation); `ok` stays `true` when suspended so
  the platform never records failure.
- **Dispatch protocol v2.** The `/__tasks/<name>` trigger unwraps `runId` +
  `steps` from the control-plane wrapper (both tolerated-absent; missing steps =
  `{}`) and threads them through the executor for replay. The `/__tasks/<id>`
  job object carries the suspended waitpoint + completed steps.
- **Local dev (no platform).** Waits resolve best-effort in-process — `sleep`
  is a real timer, `waitForTask` directly dispatches the child (`vura dev`, the
  standalone server, and `vura tasks run` all resolve children in-process), and
  `waitForToken` resolves `{ timedOut: true }` after its timeout (capped at 60s)
  — with a one-time note that durable semantics require the platform.

Package-size limit for `@celsian/vura-core` raised 128000 → 138000 bytes to
accommodate the new (heavily-documented) `runtime/steps.ts` module.

### Fixed

- **Serverless task entries now run the real executor.** The generated
  Workers task wrapper (`dist/functions/task_*/index.js`) previously hand-rolled
  its own executor: handlers received no `step`/`runId`/`steps` (any `step.*`
  task crashed on serverless), input schemas were never validated, and
  framework retries didn't run there. The entry is now a thin source that
  applies the platform dispatch header protocol and delegates to the same
  `runTaskOnce` executor as the hot server, bundled self-contained for Workers.
  Found by the Phase-2 production E2E.
- The task run envelope now carries a top-level `error` on failure (mirrors the
  last attempt's error) so platforms can propagate child-task failure messages.

## 0.5.5 - 2026-07-10

### Tasks: typed input schemas, attempt metadata, `enqueue()`

- **Typed task payloads.** A task file may `export const input = defineSchema({...})`
  (or a bare Zod-like schema). The executor validates the payload before the
  first attempt on every payload-bearing path (direct route, `/__tasks` admin
  run, dev servers, CLI `vura tasks run`); a mismatch returns `400` with the
  validation kit's error shape, the handler never runs, and no retries are
  consumed. Scheduled (cron) runs use synthetic input and are exempt.
- **Per-attempt run metadata.** Task executions now report
  `{ ok, taskName, attempts: [{ index, startedAt, durationMs, error? }], result? }`
  — the retry history that was previously invisible to callers. Additive:
  existing response fields are unchanged. The `/__tasks/<id>` job object carries
  `ok` + `attempts`; errors are message-only (never a stack in production).
- **`enqueue(taskName, payload?, { delaySeconds?, idempotencyKey? })`** — new
  public export for on-demand task runs. On a platform deployment it POSTs to
  the injected `VURA_TASK_ENQUEUE_URL` with the deployment-scoped
  `VURA_TASK_ENQUEUE_TOKEN` (durable queue, per-team concurrency, run history);
  locally it falls back to direct `/__tasks` dispatch with best-effort delay.
- **Platform dispatch header protocol.** The `/__tasks/<name>` trigger unwraps
  the control-plane wrapper body (`X-Vura-Task-Id` present → payload is
  `body.input`) and skips input validation for synthetic cron dispatches
  (`X-Vura-Cron: true`). Raw local triggers are validated as-is.

### `vura dev` serves all four page modes (Vite path)

- **`vura dev` now renders `static` and `client` pages, not just `server` and
  `hybrid`.** The Vite plugin's page middleware only matched
  `mode: 'server' | 'hybrid'`, so an app made of static pages plus a client SPA
  404'd on every page in dev (API routes worked) — the full app was only
  runnable from the built server entry. The middleware now matches all four
  modes and mirrors the production build and the standalone dev server:
  `static` pages are SSR'd fresh per request (giving live reload), and `client`
  pages are served as the SPA shell plus their browser bundle.
- **Client and hybrid browser bundles are served on demand at
  `/_then/pages/*.js`** — the same layout `vura build` emits — via esbuild with
  the `generateClientPageEntry` wrapper, so the page actually boots (`mount()`
  for client, `hydrate()` for hybrid). Previously the Vite path never emitted a
  browser bundle for hybrid pages either, so they rendered but never hydrated;
  that is fixed too.
- **New test fixture** `packages/vite-plugin/test/fixtures/pages-app` (static +
  client pages, serverless + hot API routes) and a dev-server test that boots a
  real Vite dev server and asserts all four modes plus the API surface.

## 0.5.4 - 2026-07-06

### Vura Platform adapter goes public

- **`@celsian/vura-adapter-vura` is now published to npm.** The Vura Platform
  live smoke passed (real production deploy through the public API + CLI), so
  the adapter leaves closed alpha: `private` removed, added to the publish
  package list, and the release guard in `scripts/assert-release-private.mjs`
  retired. `vura deploy`'s missing-adapter fallback now points at
  `npm install @celsian/vura-adapter-vura` instead of the closed-alpha notice.

### Cache tags

- **ISR cache tags are sanitised and capped before they hit the wire.** A
  tagged ISR response's `x-vura-cache-tag` and `Cache-Tag` headers are now built
  from a single hardened path (`buildVuraCacheTagHeader`): tags are trimmed,
  de-duplicated, stripped of control characters (no header-injection surface),
  each capped at 128 characters, with at most 64 tags per response, and any
  comma inside a tag is treated as a separator. Previously the raw declared tags
  were passed straight onto the response, uncapped and unsanitised. The
  sanitised value now authoritatively replaces the underlying ISR engine's raw
  `cache-tag`. `buildVuraCacheTagHeader`, `MAX_VURA_CACHE_TAGS`, and
  `MAX_VURA_CACHE_TAG_LENGTH` are exported from `@celsian/vura-core`.
- **The full-stack example's `/stats` ISR page now declares `tags: ['stats']`,**
  demonstrating end-to-end cache-tag emission and `revalidateTag` invalidation.
- **Docs:** the caching guide now documents the `x-vura-cache-tag` / `Cache-Tag`
  response headers, the sanitisation caps, and how project-scoped purge-by-tag
  works on Vura Platform.

## 0.5.3 - 2026-07-04

Scaffold and developer-experience release — makes a freshly created app
deploy, render styled, and demonstrate the full-stack data loop out of the box;
adds a readable client-crash error panel; migrates the toolchain to TypeScript
6 / Vite 8 / Vitest 4; and finishes the hot-placement CLI truth alignment.

### create-vura scaffold

- **Health route ships as `kind: 'serverless'`, not `hot`.** The starter's
  `src/api/health.ts` was a hot route, and hot routes are excluded from the
  serverless adapter bundles — so `vura build` for Cloudflare/Lambda silently
  dropped the health endpoint. It now ships as a serverless route so it deploys
  on every adapter, with a comment explaining when `hot` is the right choice.
- **The starter now demonstrates the full-stack data loop.** The dashboard page
  fetches an API route on mount and renders the response, so the framework's
  core client↔API loop is shown in the default app instead of being invisible.
- **Styled baseline stylesheet.** A small, dependency-free base stylesheet
  (`src/styles.ts`) is imported by every page — system font stack, sensible
  spacing/typography, and styled buttons, inputs, links, and code, with light
  and dark themes via `prefers-color-scheme`. A freshly scaffolded app renders
  styled instead of unstyled black-on-white.
- **Dashboard uses the idiomatic `useFetch` hook.** The scaffold dashboard was
  upgraded from hand-rolled `onMount` + `fetch` + signal to What-FW's `useFetch`,
  now handling loading and error states, not just the happy path (kept
  `mode: 'client'` to avoid the `useSWR`/`useQuery` server-mode heuristic).

### Data-fetching docs

- Added a **Data fetching** reference page documenting What-FW's
  `useFetch`/`createResource`/`useSWR`/`useQuery`/`useInfiniteQuery` hooks —
  real signatures, when to reach for each, the client-vs-server boundary (these
  hooks fetch in the browser; request-time server data uses server mode +
  `getServerData`), and the `useSWR`/`useQuery` server-mode auto-detection
  gotcha.

### core

- **Readable error panel instead of a blank page on client render crash.** When
  a client- or hybrid-mode page throws during its initial render,
  `mount()`/`hydrate()` used to leave the `#app` shell empty — a blank white page
  with the error only in the browser console. The generated client entry now
  wraps the boot in try/catch and renders a `role="alert"` panel: message + stack
  in dev, a generic message in prod (stack traces are not leaked to end users).

### Toolchain

- Migrated to **TypeScript 6** (`^5.7` → `^6.0.0`), **Vite 8** (`^6.4` →
  `^8.0.0`), and **Vitest 4**. The `@celsian/vura-vite-plugin` vite peer range
  widened to `^6.0.0 || ^7.0.0 || ^8.0.0` to support the new major. No runtime
  source changes were required; `@types/node` was bumped for TS6 compatibility.

### CLI — hot-placement truth alignment

- `vura routes inspect` and `vura runtime advise` now report richer runtime
  profiles: WebSocket hot routes surface as `streaming-hot`, tasks pinned to a
  hot runtime (`runtime`/`placement`/`target: 'hot'` or `hot: true`) surface as
  `task-hot`, and their scheduled dispatch surfaces as `cron-hot` instead of
  being flattened to `cron-cold`. CLI truth-alignment only — this does not claim
  live `task-hot`/`cron-hot` execution is deployed.
- Added `VURA_DISABLE_IN_PROCESS_CRON` so a hosting control plane can own cron
  dispatch for platform-placed workloads. When set to `1`/`true`/`yes`, the
  standalone runtime skips starting its in-process scheduler even when
  scheduled tasks are registered. Unset (the default) preserves the existing
  self-hosted behavior where the runtime runs its own cron. Prevents duplicate
  cron execution when an external scheduler is already dispatching.

## 0.5.2 - 2026-06-23

Runtime placement release — makes Vura route bundles deployable on hosted
hot/cold targets and aligns the framework with the current What runtime
contract.

- Runtime route bundles are now built with Vura's automatic JSX runtime and
  ship a Workers-safe `process.env` fallback for neutral (edge) bundles, so the
  same route module runs across the Node runtime, the Cloudflare adapter, and
  hosted platform hot/cold targets without a broken `process` reference.
- Production hot servers now bind to a reachable host (`0.0.0.0`) by default so
  platform-deployed hot routes are actually reachable, matching the Node
  runtime's production host behavior.
- Aligned Vura with the current What Framework runtime contract
  (`what-core`/`what-framework` `0.11.x`), replacing the older `0.8.x` pin.
- Added `vura routes inspect` and `vura runtime advise` — read-only commands
  that surface each route's effective runtime placement (static / cold / hot /
  task / cron) before any deploy or control-plane mutation.
- Excluded generated source maps from the published CLI tarball to keep it
  inside its tracked package-size budget.

## 0.5.1 - 2026-06-19

Public install and release hardening.

- `@celsian/vura-cli` no longer installs the private closed-alpha
  `@celsian/vura-adapter-vura` package as a transitive dependency. Self-hosted
  installs and the self-host audit can now resolve from public npm packages
  without pulling the managed-platform adapter.
- `vura deploy` now reports a clear closed-alpha adapter message when the
  managed-platform adapter is not installed, instead of failing during package
  resolution.
- Release private-package assertions now reject publishable packages that ship
  install-time dependencies on private workspace packages.
- Bumped production `esbuild` ranges to `^0.28.1` to clear the current
  production audit advisory.

## 0.5.0 - 2026-06-12

WebSocket origin allowlists, WebSockets in `vura dev`, cache config wiring,
`req.parsedQuery`, and Lambda nodejs22.x.

### BEHAVIOR CHANGE — query coercion no longer overwrites `req.query` (Cloudflare/Lambda adapters + `validateRequest`)

- On the Cloudflare and Lambda adapters, and in the exported `validateRequest`
  helper, validated query coercion no longer overwrites `req.query`. The raw
  string values stay on `req.query`; the validated+coerced result is surfaced
  on `req.parsedQuery` instead. This matches what the Node/celsian runtime has
  always done — previously the same handler saw coerced values on `req.query`
  on those targets but raw strings on Node.
- `req.validated.query` still carries the coerced data, unchanged.
- **Migration:** if your handlers read coerced query values off `req.query` on
  Cloudflare or Lambda (e.g. `req.query.page` as a number), switch them to
  `req.parsedQuery` or `req.validated.query`.

### `req.parsedQuery`

- When a route declares `schema.query`, the request type now includes
  `parsedQuery` carrying the validated+coerced query object — typed on the
  request across the Node runtime, both adapters, and the compat `ThenRequest`.

### Hot routes — opt-in Origin allowlist

- Hot routes can now declare an Origin allowlist:
  `export const route = { kind: 'hot', origins: ['https://app.example.com'] }`.
  Cross-site browser WebSocket handshakes whose `Origin` is not on the list are
  rejected with a 403 before upgrade.
- Opt-in only: routes that don't set `origins` keep the existing accept-all
  behavior. An empty list (`[]`) denies all browser origins. Entries must be
  literal strings in the route export (they are read from the route's static
  config at scan time).

### WebSockets in `vura dev`

- Hot routes now accept WebSocket connections in dev — both the Vite dev path
  (`@celsian/vura-vite-plugin`, coexisting with Vite's own HMR socket) and the
  standalone `vura dev` server.
- The module instance is shared between WebSocket and HTTP handling per route,
  so module-level state (rooms, counters) is consistent across both.
- Route edits apply on the next connection; already-open sockets keep their
  existing handler. On route rescan, a notice reminds you that open clients
  keep the old room registry — reconnect to rejoin.
- Rescans are atomic in the standalone dev server: adding or deleting a route
  file takes effect on the first rescan, and a broken edit (syntax error)
  fails the rescan loudly while the last good routes keep serving — the dev
  server never crashes or wedges. On the Vite path, a route module that fails
  to load at connection time rejects the WebSocket handshake with a 500.

### Cache config wired into the generated server entry

- `VuraCacheConfig` from `vura.config` is now wired into the entry generated by
  `vura build`: `store`, `dir`, `maxEntries`, and CDN ids are emitted as
  literals.
- Secrets are **never** serialized into the entry — `revalidateSecret` and the
  CDN `apiToken` are always read from env at runtime
  (`VURA_REVALIDATE_SECRET` / `VURA_CDN_API_TOKEN`).
- `store: 'redis'` is a build-time error: a redis store needs a live client
  instance, which is not serializable at build time. Use the programmatic path
  (`createVuraCache({ store: 'redis', redisClient })`) instead.

### Self-host audit extended A0–A9 → A0–A12

- The self-host audit now proves static (A10), client (A11), and hybrid (A12)
  pages are served correctly from one generated entry, with the serving layer
  asserted per mode.
- The hybrid build warning was narrowed to the true limitation (dynamic
  param-pattern hybrid pages only) instead of warning on every hybrid page.

### adapter-lambda

- Default runtime bumped `nodejs20.x` → `nodejs22.x`.
- SAM template dedup: `Runtime`/`Architectures`/`MemorySize`/`Timeout` are
  inherited from `Globals` instead of repeated per function (fixes cfn-lint
  E3032/E3037).
- Per-function `package.json` with `{"type":"module"}` is emitted so Lambda's
  Node runtime accepts the ESM handler.
- These shipped on main since 0.4.0 and are first released here.

### Deprecations

- `ThenRequest`/`ThenReply`/`ThenHandler` removal is **deferred to 0.6** (the
  0.4.0 deprecation notices said v0.5). The aliases keep working in 0.5.x;
  deprecation strings updated accordingly.

## 0.4.0 - 2026-06-11

Hot routes, background tasks, and auth helpers.

### Hot routes (`kind: 'hot'`)

- Routes with `export const kind = 'hot'` (shorthand) or
  `export const route = { kind: 'hot' }` now enable a real WebSocket upgrade
  path backed by the Celsian `WSRegistry`. The route object wins when both are
  present; the shorthand also works for `'task'`.
- WebSocket messages are capped at 1 MB per frame (`maxPayload`) — ws's 100 MB
  default is too permissive for a public server.
- Export `websocket(peer: HotPeer, req: HotRequest)` in the route file to handle
  connections. Called once per open connection.
- `peer.send(data)` — fire-and-forget string or `ArrayBuffer` to this peer; no-op
  after close.
- `peer.broadcast(data, excludeSelf?)` — keyed by **concrete pathname** (e.g.
  `/api/chat/lobby`), not the route pattern — natural "room" semantics. Cross-room
  broadcast requires iterating peers manually.
- Binary frames are delivered as `ArrayBuffer` (correctly detected via `isBinary` —
  fixes prior version that stringified all frames including binary payloads).
- `req.params` carries path params extracted from the route pattern.
- SIGTERM drain: on shutdown the server sends close code `1001` (going away) to all
  open hot-route connections and waits for the drain to complete before exiting.
- New deploy templates (`dist/Dockerfile`, `dist/fly.toml`) emitted by `vura build`
  enable `fly deploy ./dist` without manual configuration.
- **Per-process state caveat**: `WSRegistry` is in-process; multi-instance
  deployments require an external message bus (e.g. Redis pub/sub) for cross-instance
  fan-out. See Celsian ws-redis docs.

### Background tasks on celsian cron

- Routes with `export const route = { kind: 'task' }` are now wired to the Celsian
  cron engine. Export `schedule = '0 3 * * *'` (cron expression) for automatic
  scheduling; omit for manual-trigger-only tasks.
- `runTaskOnce` — the canonical task executor: retry + per-attempt timeout +
  exponential backoff (100 × 2^attempt ms, capped at 30 s). Sync handlers work.
  Exported from `@celsian/vura-core` for use in custom wiring.
- `/__tasks` admin endpoint: `GET /__tasks` lists registered tasks + last run status;
  `POST /__tasks/:name` triggers a task manually with optional JSON body input.
  Auth: timing-safe bearer compare via sha256 (`THEN_TASK_SECRET` env), falls back
  to localhost-only in dev/test.
- Overlap guard: cron tick is skipped if the same task is still running from the
  previous tick (logs a warning). Manual POST triggers bypass this guard.
- Bounded result store: up to 10 000 jobs retained; evicted forward (no full sort).

### `vura tasks` CLI

- `vura tasks list` — print all registered tasks and their schedules.
- `vura tasks run <name>` — trigger a named task immediately (local dev / CI).

### Auth helpers

- `cookieSession(opts)` — returns a celsian `onRequest` hook that populates
  `req.session` with a signed, auto-persisted cookie session. Uses synchronous
  HMAC-SHA-256 via `node:crypto` — no external deps. Set-Cookie emitted
  automatically on session change across all celsian response paths (plain-object
  return, `reply.json`, `reply.html`, `reply.send`).
  **Limitation**: handlers that return a raw `new Response(...)` bypass celsian's
  header-merging path; Set-Cookie is NOT emitted in that case.
- `jwt` + `createJWTGuard` — re-exported from `@celsian/jwt`; no separate install
  needed.

### `ws` optional peer dependency

- `ws ^8.0.0` is listed as an optional peer dependency of `@celsian/vura-core`.
  Install it (`npm install ws`) only when deploying hot routes to a Node.js server.
  Serverless and Cloudflare Workers adapters do not require it.

### Breaking changes — removed legacy task exports

The following symbols were removed from `@celsian/vura-core`'s public API in 0.4.0
(they existed in 0.2.x but were never re-exported in 0.3.0):

- `TaskRunner` — replaced by `runTaskOnce` + `registerTaskCrons`
- `MemoryQueue` — replaced by `createTaskResultStore`
- `CronScheduler` — replaced by the Celsian cron integration in `registerTaskCrons`
- `parseCron` — replaced by cron strings passed directly to `@celsian/core`'s
  `app.cron()`

**Migration**: replace `new TaskRunner(...)` / `new MemoryQueue()` / `new CronScheduler()`
usages with `runTaskOnce` + `createTaskResultStore` + `registerTaskCrons` as shown in
the `packages/core/src/runtime/tasks.ts` source.

### create-vura scaffold additions

- Default scaffold now includes `src/api/chat.ts` — a hot-route WebSocket echo/broadcast
  example with inline documentation of the full peer contract.
- Default scaffold now includes `src/api/cleanup.ts` — a scheduled task example
  (`0 3 * * *`) with `vura tasks run cleanup` documented in a comment.
- Scaffold declares `ws` as a dependency (the chat example needs it) and
  ignores `.env` files by default.

### Fixes

- **Client-mode pages now actually mount in production builds.** Previous
  versions bundled the raw page module and never called `mount()` — the page
  sat on its loading placeholder forever. The build now generates a
  mount/hydrate entry per client/hybrid page, and `vura dev` serves client
  pages with the same contract instead of SSR-ing them (which crashed hook
  components).
- Array values in route/page config are parsed (`tags: ['posts']` no longer
  silently dropped; string form also works).
- Schema `query` keys now validate the querystring (mapped to celsian's
  `querystring`). Validated values are NOT coerced back into `req.query` yet —
  read raw strings; coercion write-back is planned.
- Building with the Cloudflare or Lambda adapter warns when hot routes are
  skipped (they need a persistent host) instead of dropping them silently.
- `revalidateTag`/`revalidatePath` imported inside Lambda function bundles are
  warn-only stubs (build parity with Cloudflare; real revalidation must reach
  the cache host's `/__vura/revalidate` webhook).

## 0.3.0 - 2026-06-11

Rebased on what-framework 0.11 + what-isr ISR engine + Celsian API layer.

### What-Framework 0.11 rebase

- Removed the built-in SSR renderer; Vura now delegates directly to what-framework's `renderToString` and `createRequestHandler` exports.
- Server entry is generated as a thin wiring file and bundled self-contained by esbuild — no framework internals leak into userland.

### ISR engine via what-isr

- `revalidateTag` and `revalidatePath` are now first-class exports from `@celsian/vura-core`.
- Page config supports `revalidate` (TTL in seconds) and `tags` (string array) fields.
- `/__vura/revalidate` webhook endpoint activates on-demand ISR via tag/path.
- Cloudflare and Fastly CDN purge config available on `createVuraCache` for
  custom `startVuraServer` setups (wiring it through `vura.config` is planned;
  the generated entry currently configures `revalidateSecret` only).

### API layer on @celsian/core

- API routes now run on a `CelsianApp` instance (from `@celsian/core ^0.5.2`).
- Route handlers support both schema-first (Celsian options object) and plain function form.
- Global hooks (`onRequest`, `onResponse`, `onError`) are mapped to Celsian lifecycle hooks.
- Dev mode, standalone dev server, and production all use the same CelsianApp — dev/prod parity.

### Breaking changes / deprecations

- **`ThenRequest` / `ThenReply` deprecated** — use `CelsianRequest` / `CelsianReply`. A compat alias keeps existing code working during migration:
  - `req.body` still works via compat alias of `parsedBody`.
  - `req.headers['x']` → `req.headers.get('x')` (Headers object, not plain record).
  - `req.url` is now a full URL string — use `new URL(req.url).pathname` to get the path.
- `onResponse` hooks receive a synthesized `responseInfo` object; `hadError` is always `false` on the success path.
- Intentional API 404s are now honoured in dev mode (previously swallowed by the dev middleware).

### Migration snippet

```ts
// Before (0.2.x)
import type { ThenRequest, ThenReply } from '@celsian/vura-core';
export function GET(req: ThenRequest, reply: ThenReply) {
  const path = req.url;               // was already a path string
  const ct   = req.headers['content-type'];
  return reply.json({ ok: true });
}

// After (0.3.0)
import type { CelsianRequest, CelsianReply } from '@celsian/vura-core';
export function GET(req: CelsianRequest, reply: CelsianReply) {
  const path = new URL(req.url).pathname;   // req.url is now a full URL
  const ct   = req.headers.get('content-type');
  return reply.json({ ok: true });
}
```

## 0.1.0 - 2026-05-10

Initial Vura/ThenJS public package release candidate.

- Ships the core runtime, compiler, CLI, Vite plugin, create app scaffold, and deployment adapters.
- Includes production static serving, API/task hardening, CLI `vura`/`thenjs` aliases, and clean tarball smoke coverage.
- Excludes the native compiler prototype from npm publishing until platform-specific native artifacts are released.
