<!-- description: What vura build writes into dist/, where each page, API route and bundle ends up, and why each one is bundled separately. -->
# Build output

`vura build` writes everything into `dist/`. This page describes what ends up
where, and the one property of it that changes how you write code.

Each CLI build prepares its artifacts in a staging directory. After the build
and adapter finish, the CLI moves the previous `dist/` to a backup and renames
the staged output into place. Readers can briefly see no `dist/` between the
two renames. Start production processes from the completed build output.

A failure before publication leaves the previous output in place. If the final
rename fails, the CLI attempts to restore the backup. If that also fails or
publication is interrupted, check `.vura-build-lock/`. After confirming no
publisher is running, restore `.vura-build-lock/dist` to `dist/` if `dist/` is
missing and the backup exists. Remove the lock directory once the desired
output is in place, then retry the build.

```
dist/
  server/
    entry.js            the server, self-contained
    package.json        { "type": "module" }
    pages/**            server and hybrid page modules, and their layouts
    api/**              API route modules
    actions/**          server action modules
    middleware.js       src/middleware.ts, if the project has one
  static/
    index.html          prerendered static and hybrid pages
    <route>/index.html
    _then/pages/*.js    browser bundles for client and hybrid pages, content-hashed
    _then/pages/_chunks/*.js  code those bundles share (only with build.splitting)
  public/**             authored downloads and other public assets
  precompressed-public/**  generated encodings of public assets for the Node server
  functions/
    api_*/index.js      one Worker per serverless API route, with middleware.js
    task_*/index.js     one per task route
    vura_pages/index.js       server pages, unless dedicated (see below)
    vura_actions/index.js     /__vura/action
    vura_middleware/index.js  the middleware alone, for static files
    _sources/**         the generated sources of the vura_* functions
  package.json          { "type": "module" } + pinned runtime dependencies
```

Run the server with `node dist/server/entry.js`; that is what a Dockerfile's
`CMD` points at too. `dist/static/` is what a CDN serves.

Each client or hybrid page gets one self-contained browser bundle, named after
its content so it can be cached forever; the built-in server sends it as
`immutable`.

With `build.splitting: true`, a module that more than one page's entry imports
goes into a shared chunk under `_then/pages/_chunks/`, and each page's HTML
preloads the chunks its entry needs (`<link rel="modulepreload">`). A visit then
downloads fewer bytes in total, since What Framework arrives once for the whole
site, but the first page makes one request per chunk instead of one. Turn it
on when your server or CDN speaks HTTP/2 or HTTP/3; the built-in Node server
speaks HTTP/1.1.

## Worker functions

Everything under `dist/functions/` runs on a Worker runtime such as
Cloudflare Workers, with `nodejs_compat` and no `node_modules`. Each
`<name>/index.js` is self-contained. Imports of the Node built-ins workerd
provides under `nodejs_compat` are left for it to supply. It has no
`node:sqlite`, `node:sea`, `node:ffi` or `node:test`.

`vura_pages` serves every server page in one Worker, behind the project's
middleware. Hybrid, static and client pages are files in `dist/static/` and
are in no function. The server entry still serves every page, so a Node
deployment is unchanged.

One Worker for all pages, rather than one per page, shares layouts, What and
the renderer, and starts cold once. The cost is one size budget and one cold
start for every page. A page that needs Node or its own resources can opt out:

```tsx
export const page = { mode: 'server', compute: { class: 'dedicated' } };
```

That page stays only in the server entry. So does any `compute` other than
`{ class: 'function' }`, such as `{ class: 'hot' }`.

### What stays on the hot server

The build never fails over a Worker function. What a Worker cannot run stays
on the hot server, and one warning names it:

- A page, API route or task that imports something a Worker lacks, such as
  `node:sqlite`. Only that one is left out.
- A page, API route or task whose Prisma client needs Node.
  `@prisma/client/edge` stays in a Worker, and so does a Prisma 6 client
  generated with `--no-engine` for Accelerate. Types never move a route, nor
  does an import nothing uses.
  With Prisma 4 or 5, a route that loads the client only in one branch, with
  `await import()` or in a `try`, moves as well.
  The generator `prisma-client-js` of Prisma 7 with an `output` of its own
  stays in a Worker too, where its enums work and its queries fail. Give a
  route that queries with it `compute: { class: 'dedicated' }`.
- A page, API route or task with a package whose Workers build imports a
  `.wasm` file. The bundle of a Worker cannot hold one.
- A page whose code generates code where a request can run it. workerd
  allows `eval`, the `Function` constructor and WebAssembly compiled from
  bytes while a module loads, and refuses them inside a request with a 500.
  So code at a module's top level is fine. So is a feature check: a call
  with only string-literal arguments, in a `try` whose `catch` throws
  nothing, such as `try { new Function('') } catch {}`. The build reads each
  bundle's syntax tree for the rest and traces each use to the pages that
  import it. It catches `eval(...)`, `(0, eval)(...)`, `Function(...)`,
  `new Function`, `new globalThis.Function`, `const C = Function`, and
  `WebAssembly.compile`, `compileStreaming`, `instantiate`,
  `instantiateStreaming` and `Module`. It skips zod 4, which turns its
  code generation off on Workers. It cannot follow every alias. A page
  whose code generation it misses can say `compute: { class: 'dedicated' }`,
  and a page it flags wrongly can say `compute: { class: 'function' }` to
  stay in `vura_pages`, with a warning.
- Server actions that cannot be bundled, or that generate code the same way.
- Middleware that cannot be bundled. Every server page then stays on the hot
  server too, and the manifest says so: `resolveMiddlewarePlacement` gives
  `dedicated`. Every API route then answers 503 on Workers rather than run
  without the middleware, until the platform serves it from the hot server,
  and the warning lists those routes. The matcher does not narrow that: a
  module that ran can match more than its source says.

Middleware that only generates code where a request can run it keeps running
in Workers, with a warning. A dependency often holds such code without ever
calling it, and turning the middleware off would leave its routes unguarded.

A page with `revalidate` renders on every request in `vura_pages`, which has
no ISR cache. The warning names it. Mark it dedicated to keep the ISR cache.

A Node-only deployment can skip all of this with
`build: { workerFunctions: false }` in `vura.config`. API functions are then
written as they were before they ran the middleware, and the manifest has no
`functions` table.

### Requests and errors

`vura_actions` serves `GET` and `POST /__vura/action` with the global hooks
around it, as the Node server does. It caps the request body at
`api.bodyLimit`, 1 MiB by default, and answers a larger one with Celsian's 413.

`vura_middleware` answers whether a static file may be served:

- `x-vura-middleware: respond` comes with the middleware's own response.
- A 204 with `x-vura-middleware: next` carries the headers to add to the file.
- `x-vura-middleware-private: 1` means the file must go out as
  `cache-control: private, no-store`.

An edge strips the `x-vura-middleware` headers before it answers. The
manifest's middleware entry carries the `config.matcher` patterns when the
runtime is sure to read them as written, and `middlewareMayRun` from
`@celsian/vura-contract` says whether a path needs the middleware asked at
all. The build carries them only when:

- the module has a top-level `export const config = { ... }`, with only plain
  properties (a type assertion or `satisfies` around it is fine);
- `matcher` is a string or an array of strings;
- the module reads `config` nowhere else, and has no direct `eval`;
- no module the middleware imports, the middleware itself included, imports
  the middleware back.

Otherwise the entry has no matcher, and the middleware may run on any path.

An error that nothing else catches, in the middleware or elsewhere, gets the
Node server's answer: a 500 with `{"error":"Internal Server Error"}` and
`cache-control: private, no-store`.

`dist/manifest.json` lists the functions written in its `functions`
table, and `resolvePagePlacement` from `@celsian/vura-contract` says whether a
page is static, in a function or on the hot server. `_sources/` is the input
to those bundles and is not deployed.

---

## Incremental build cache and parallel precompression

`vura build` keeps a content-addressed build cache under `.vura/cache/build` so
warm rebuilds skip unchanged esbuild stages and compression work:

- **Content-addressed stage cache:** each build stage is keyed by a SHA-256 hash
  of its actual esbuild metafile inputs (project source files hashed by content,
  `node_modules` inputs fingerprinted by size/mtime/inode stat metadata),
  combined with `package.json`, `vura.config.*`, Node/esbuild/What versions, and
  core build-module signatures.
- **Reflink restores and overlapped writes:** unchanged stage outputs restore
  with copy-on-write reflinks (`COPYFILE_FICLONE`) when the filesystem supports
  them. Background cache writes overlap with subsequent build phases and flush
  before atomic `dist/` publication.
- **Fresh build-time rendering:** static and hybrid page HTML rendering always
  executes fresh so dynamic build-time loaders stay current.
- **Parallel precompression:** compressible assets of 1 KiB or larger are
  precompressed to `.br` (Brotli quality 9 with adaptive `BROTLI_PARAM_LGWIN`
  capped at 16 / 64 KiB to keep encoder memory bounded) and `.gz` (level 9),
  cached by source content hash. Up to 16 workers restore cached variants in
  parallel while a 4-slot semaphore caps concurrent native encoders.
- **Bypass the cache:** set `VURA_NO_CACHE=1` to force a cold build without
  reading or writing `.vura/cache/build`.

---

## Each server module is bundled separately

This is worth knowing before you write anything that expects shared state.

`dist/server/entry.js` inlines its dependencies. The modules beside it (a page,
an API route, an action, middleware) are each bundled on their own, and each
resolves `@celsian/vura-core` through an internal shim that inlines **its own
copy** of the runtime. Every page and every layout is its own bundle.

The upside is that a serverless target can ship one route without the rest of
the application. The consequence is that **a module-level value is not shared
between them**.

```ts
// src/lib/cache.ts
export const cache = new Map();   // NOT one Map in a built app
```

A page and an API route that both import this get a `Map` each. In `vura dev`
they share one, because dev loads modules through Node's cache, so this is a
class of bug that only appears in production.

**For genuinely process-wide state, key it on a symbol:**

```ts
const KEY = Symbol.for('myapp.cache');
const store = globalThis as unknown as { [KEY]?: Map<string, unknown> };
export const cache = (store[KEY] ??= new Map());
```

`Symbol.for` returns the same symbol for the same string in every copy, so
every bundle reaches the same object. Vura's own loader context and action
registry work exactly this way.

For state that must survive a restart or be shared across instances, this is
still the wrong tool. Use a database, or Redis, or a [hot route](/ladder/4-hot)
if you want it in memory and addressable.

### `instanceof` across the boundary

The same split means a class from `@celsian/vura-core` is a different class
object in each bundle:

```ts
// in an API route
throw notFound('No such user');
```

```ts
// somewhere in the entry bundle
if (err instanceof HttpError) { … }   // false, for the error above
```

Vura handles this internally for the errors it raises: every `HttpError` carries
a `Symbol.for('vura.http-error')` brand, and Vura recognises its own errors by
that brand rather than by `instanceof`, so a thrown `HttpError` reaches the
client with the right status from any bundle. A registry symbol is the same
symbol in every copy, which is exactly what a class is not.

The reverse also holds: an error Vura did not construct does not carry the
brand, so a library error that happens to have a `statusCode` field cannot pick
its own HTTP status. It gets a sanitised 500.

If you write your own error class and compare it with `instanceof` across a page
and an API route, it will not match. Compare a discriminant field instead, or
use a registry symbol the way Vura does:

```ts
export class AppError extends Error {
  readonly kind = 'AppError' as const;
}

function isAppError(e: unknown): e is AppError {
  return e instanceof Error && (e as AppError).kind === 'AppError';
}
```

### Prisma's client in a bundle

A server bundle is an ES module, which has no `__dirname` and no `__filename`.
The client of Prisma 4.10 to 6 needs both, so the build gives it the folder and
file of the bundle. Do not use either in your own code: use `process.cwd()` for
a file in the project. A route that sets them itself, to load Prisma 5 in a
Worker, now runs on dedicated compute: import from `@prisma/client/edge` to keep
it in a Worker.

As that client loads, the server reads `.env` from the folder it was started in,
and keeps every variable that is already set. It reads no other `.env`. The
generator `prisma-client` of Prisma 6 does not read it by itself, bundled or
not, and nor does Prisma 7: set the variable. In production, set `DATABASE_URL`
itself in any case.

A relative path in that URL, such as `file:./dev.db` or a certificate, counts
from the schema's folder, as it does unbundled, whatever folder the server was
started in. The schema has to lie where it did when you built, seen from `dist`.
Without it, as in an image made from `dist` alone, the path counts from
`dist/server`, which every build writes anew. In production, use a full path.
With Prisma 7 the driver adapter opens the file, and counts from the folder the
server was started in. `@prisma/adapter-libsql` works in a bundle.
`@prisma/adapter-better-sqlite3` stops with "__filename is not defined".

The build also puts Prisma's query engines beside the bundle, with the
`schema.prisma` of the generated client, so `dist` has what the client needs.
Name every system the server runs on before you build:

```prisma
generator client {
  provider      = "prisma-client-js"
  binaryTargets = ["native", "debian-openssl-3.0.x", "linux-arm64-openssl-3.0.x"]
}
```

The second is Linux on x64, the third on arm64, such as Docker on a Mac with
Apple silicon. Each adds 14 to 20 MB to `dist/server`. The engine needs OpenSSL,
which `node:22-slim` lacks: the `dist/Dockerfile` the build writes then installs
it, and a Dockerfile of your own needs this line as well:

```dockerfile
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates openssl
```

`ca-certificates` is for a database whose certificate Prisma has to check
(`sslaccept=strict`): the engine asks the system's list, which is empty there.

Prisma 7 has no engine file. With two Prisma clients in one app, use Prisma 5
or later: version 4 reads `schema.prisma`, and only one fits there.

Prisma 8 has no `prisma generate` and generates no client. It was not tested
with Vura.

---

## What reaches the browser

Only two things: the content-hashed bundles under `dist/static/_then/pages/`,
and whatever is inlined in a prerendered HTML file.

A `static` page ships **no** framework JavaScript at all. A `client` or
`hybrid` page ships one bundle, built for the browser, which is where
`what-framework` is inlined (a browser has no module resolver).

A page that imports a file under `src/actions/` gets a generated fetch stub in
its place, written from the names of the file's exports alone, so a credential
in an action module stays on the server. The build stops when a browser bundle
holds the source of an action file all the same. See
[server actions](/reference/actions#what-browser-code-can-import).

Everything else on the server side keeps `what-framework` external, so a
running app holds one copy of the framework per process rather than one per
page.

---

## The generated `package.json` files

Three are written, and the difference between them matters for containers.

| File | Contents |
|---|---|
| `dist/package.json` | `{ "type": "module" }` **plus the runtime dependencies** the server bundles kept external, with the version pinned to what the project has installed |
| `dist/server/package.json` | `{ "type": "module" }` only |
| `dist/functions/package.json` | `{ "type": "module" }` only |

The two inner ones exist so Node treats those subtrees as ESM even when the
project itself has no `package.json` or defaults to CommonJS.

The one that carries dependencies is **`dist/package.json`**:

```json
{
  "type": "module",
  "dependencies": { "what-framework": "0.15.0" }
}
```

A Dockerfile that copies `dist/` and runs `npm install --omit=dev` from
`dist/` therefore installs exactly what `entry.js` needs. Running it from
`dist/server/` installs nothing, which is a container that starts and then dies
on its first request with `ERR_MODULE_NOT_FOUND`. The
[Docker guide](/self-host/docker) uses the correct path.

---

## Reproducing a problem

If something works in `vura dev` and not in a built app, the difference is
almost always one of the above: dev shares module instances and a build does
not. Build it and boot it:

```bash
vura build
node dist/server/entry.js
```

To see whether a value is inlined rather than imported, look for the import:

```bash
grep -c "from \"what-framework\"" dist/server/pages/*.js
```

A server page bundle should import it. If it has no imports at all, it inlined
a copy.
