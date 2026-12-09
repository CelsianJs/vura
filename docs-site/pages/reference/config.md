<!-- description: Complete reference for vura.config.ts, with the default for every option when no config file is present. -->
# vura.config reference

Place the config in the project root. If more than one file exists, Vura uses the first in this order: `vura.config.js`, `vura.config.mjs`, `vura.config.ts`. When none exists, Vura uses the defaults below.

`vura build`, `vura dev`, `vura admin`, `vura manifest`, `vura routes inspect`, `vura runtime advise` and `vura tasks` can load a TypeScript config starting with Node 20.0.0. Use ES module syntax with a default export and TypeScript syntax that can be removed without generating JavaScript, such as type annotations and type-only imports. Use explicit file extensions for relative imports. Each helper keeps its own file URL and resolves packages from its own directory.

On Node without built-in TypeScript support, Vura transpiles `.ts` and `.mts` ES modules imported by the config and its helpers. That includes dynamic imports from callbacks such as an adapter's `buildEnd`. Use `.cjs` for compiled CommonJS helpers. If the selected config cannot load or a setting fails validation, the command exits with an error that names the file.

```ts
// vura.config.ts
import { defineConfig } from '@celsian/vura-core/config';

export default defineConfig({
  // all fields are optional
});
```

`@celsian/vura-core/config` exports `defineConfig` and the config types alone. Importing `defineConfig` from `@celsian/vura-core` works too, but the package root also loads the server runtime, which makes every `vura build` load about 140 more modules. `vura build` reads the config before it does anything else, so that cost lands on every build.

## Node 20.0 through 20.5 startup hooks

On these versions, Node installs ESM loaders at startup. Vura can restart automatically to load a TypeScript config when there are no user preloads or loaders. With startup hooks, Vura exits before running the command so the hooks run in a single Node invocation.

Pass the Vura loader on the initial Node command line alongside any custom loaders. Move hook flags from `NODE_OPTIONS` onto that command line and keep other Node options as usual. Node runs `--require` preloads in the loader worker too. For one-time app setup, use `--import` with the existing preload module, including CommonJS modules. Node runs these imports after loader initialization.

```sh
cli="$PWD/node_modules/@celsian/vura-cli"
node --experimental-loader ./node_modules/@celsian/vura-cli/dist/config-hooks.js \
  --import ./setup.cjs "$cli/bin.cjs" build
```

This applies when Vura selects `vura.config.ts`. Node 20.6 and later can initialize the loader in the running CLI.

## Top-level keys

| Key | Type | Default | Effect |
|---|---|---|---|
| `root` | `string` | `process.cwd()` | Project root. Relative values resolve from the config file’s directory. |
| `pages.dir` | `string` | `src/pages` | Project directory scanned for pages and layouts. The page URL is relative to this directory. |
| `pages.defaultMode` | `'static' \| 'server' \| 'client' \| 'hybrid'` | `'static'` | Fallback rendering mode. An explicit `page.mode` or inferred server rendering takes precedence. |
| `api.dir` | `string` | `src/api` | Project directory scanned for API routes. URLs stay under `/api`. |
| `api.defaultKind` | `'serverless' \| 'hot' \| 'task'` | `'serverless'` | Fallback kind for files that export neither `kind` nor `route`. Tasks still require a `POST` handler. |
| `api.bodyLimit` | `number` (bytes) | `1048576` (1 MiB) | Largest request body an API route accepts on the built-in Node server and in `vura dev`. A larger body gets Celsian's `413 Payload Too Large`. `0` turns the limit off. Anything other than a whole number of bytes, 0 or more, stops the build or dev server when the config loads. Server action arguments keep their own 1 MiB cap. Cloudflare and Lambda builds ignore it and keep their platform's request limits. |
| `security.headers` | `false \| Record<string, string \| false>` | the three defaults below | Security headers sent on every response: pages of every mode, `public/` and `/_then/` files, API routes, server actions, errors and redirects, on the Node server, in `vura dev`, in `dist/functions/` and in the Cloudflare and Lambda adapters. A header the app sets itself (a route, middleware, a hook or a page) always wins. `false` sends none. An object changes a header's value, removes a default with `false`, or adds a header such as `Strict-Transport-Security` (names are case-insensitive). See [Security headers](#security-headers). |
| `static.publicCacheControl` | `string` | `'public, max-age=0, must-revalidate'` | `Cache-Control` for files the built-in Node server and `vura dev` serve from `public/`. The default makes browsers revalidate, which the server answers with a `304` when the file is unchanged (every static file has an `ETag` and `Last-Modified`), so an edited `robots.txt` or favicon is seen after a redeploy. Set a longer lifetime, such as `'public, max-age=86400'`, if your `public/` files rarely change. Content-hashed `/_then/` bundles are always `immutable`, and prerendered pages always revalidate. A value that is not a non-empty single-line string stops the build or dev server when the config loads. |
| `adapter` | `VuraAdapter` | `undefined` (Node built-in) | Deployment adapter. Omit for Node/VPS/Docker/Fly; set to one of the adapter packages for Cloudflare Workers or Lambda. |
| `vite` | `Record<string, unknown>` | `{}` | Vite config overrides merged into the dev and build Vite config. Same keys as `vite.config.ts`; Vura's own settings take precedence over conflicting keys. |
| `cache` | `VuraCacheConfig` | `undefined` | ISR/on-demand revalidation cache. See the cache sub-keys below. |
| `build.minify` | `boolean` | `true` | Minify the browser bundles `vura build` writes. Set `false` to read or debug production bundles; they stay in What production mode either way. `vura dev` never minifies. |
| `build.splitting` | `boolean` | `false` | Move modules that several pages' browser bundles share, What Framework first among them, into content-hashed chunks under `dist/static/_then/pages/_chunks/`, and list the chunks each page's bundle imports as `<link rel="modulepreload">` in its HTML. A visit downloads fewer bytes in total, but the first page makes one request per chunk instead of one, so turn it on when your server or CDN speaks HTTP/2 or HTTP/3. `vura dev` never splits. |
| `build.precompress` | `boolean` | `true` | Generate smaller brotli and gzip copies of compressible files of 1 KiB or more. Copies for `dist/static` sit alongside their source files. Public copies go under `dist/precompressed-public` so authored archive downloads keep their bytes. Brotli uses adaptive `lgwin` capped at 16 (64 KiB) with a 4-encoder concurrency limit and up to 16 parallel cache-restore workers. The Node server uses the highest accepted encoding q-value, preferring brotli on a tie. With an adapter, Vura leaves compression to the adapter. Set `VURA_NO_CACHE=1` to bypass `.vura/cache/build`. |
| `build.workerFunctions` | `boolean` | `true` | Write server pages, server actions and middleware as Worker functions in `dist/functions/`, and run the middleware in each API function there. See [Build output](/reference/build-output/). `false` skips them for a deployment that runs only the Node server: no `vura_*` functions, API functions without the middleware, and no `functions` table in the manifest. |

## Routing

Set `pages.dir` and `api.dir` to directories inside the project root. Relative
paths resolve from `root`. Include the new folders in your `tsconfig.json`
when it limits which files TypeScript processes. Lifecycle hooks keep their conventional locations,
`src/api/_hooks.*` or `src/hooks.*`. Middleware and actions continue to use
`src/middleware.*` and `src/actions/`.

When starting Vite directly, import `vuraPlugin` from `@celsian/vura-vite-plugin`
(the older `thenPlugin` name remains exported as a deprecated alias) and pass
the same `pages`, `api`, `bodyLimit`, and `security` options:

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import { vuraPlugin } from '@celsian/vura-vite-plugin';

export default defineConfig({
  plugins: [vuraPlugin({ pages: { dir: 'src/pages' }, api: { dir: 'src/api' } })],
});
```

The `vura dev` command passes your `vura.config` routing, body-limit, and
security settings to `vuraPlugin()` automatically.

## Security headers

With no config, every response carries:

| Header | Value |
|---|---|
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `X-Frame-Options` | `SAMEORIGIN` |

There is no `Strict-Transport-Security` and no `Content-Security-Policy` by default, because both depend on how the app is deployed. Add them here when you know the answer:

```ts
export default defineConfig({
  security: {
    headers: {
      'x-frame-options': 'DENY',          // change a default
      'referrer-policy': false,           // remove a default
      'strict-transport-security': 'max-age=63072000; includeSubDomains', // add one
    },
  },
});
```

`security: { headers: false }` turns all of them off. A value that is not a non-empty single-line string or `false`, or an invalid header name, stops the build or dev server when the config loads, naming the key. The Cloudflare adapter also writes the headers into `assets/_headers`, so files Workers Static Assets answers before the Worker runs carry them; a header your own `public/_headers` already names is left to your rule.

An app you wrap yourself with `createWorkerHandler(app)` or `createLambdaHandler(app)` gets the same defaults. Those helpers do not read `vura.config`, so pass the setting as a second argument: `createWorkerHandler(app, { security: { headers: false } })`.

## Cache sub-keys (`cache.*`)

These are the fields of `VuraCacheConfig`, nested under the `cache` key.

| Key | Type | Default | Effect |
|---|---|---|---|
| `cache.store` | `'memory' \| 'filesystem' \| 'redis'` | `'memory'` | Backing store for the ISR cache. `filesystem` persists across server restarts; `redis` shares state across multiple instances. |
| `cache.dir` | `string` | `.vura/cache` | Directory for `filesystem` store. Ignored when `store` is not `'filesystem'`. |
| `cache.redisClient` | `unknown` | `undefined` | An already-constructed Redis client (e.g. from `ioredis`). Required when `store === 'redis'`. Vura does not own the connection lifecycle — open and close it yourself. |
| `cache.maxEntries` | `number` | `1000` | Maximum in-memory cache entries for the `memory` store. Use a whole number of entries, 0 or more. `0` disables storage. Ignored for other stores. |
| `cache.revalidateSecret` | `string` | `undefined` | Shared secret for the `POST /__vura/revalidate` webhook. If omitted, the webhook handler is not registered and on-demand revalidation is disabled. |
| `cache.cdn.provider` | `'cloudflare' \| 'fastly'` | `undefined` | Optional edge-purge CDN adapter. |
| `cache.cdn.zoneId` | `string` | — | Cloudflare zone ID. Required when `provider === 'cloudflare'`. |
| `cache.cdn.apiToken` | `string` | — | Cloudflare or Fastly API token. |
| `cache.cdn.serviceId` | `string` | — | Fastly service ID. Required when `provider === 'fastly'`. |

Vura writes persistent ISR entries under the `vura-isr-v2` filesystem subdirectory or Redis namespace. Existing entries stay in the old store. Drain old instances and purge previously cached responses at the CDN before sending traffic to the upgraded app. On rollback, point the older runtime at an empty, isolated filesystem directory or Redis logical database or dedicated Redis instance before restoring traffic. Use a dedicated instance if your Redis service supports only database 0. Keep both previously used stores offline and purge shared CDN entries again. Returning to the old application also restores its old caching behavior. Disable shared ISR for personalized routes until the guarded runtime is back in service. Before rolling forward again, start with an empty v2 namespace if writes during rollback could have made its entries stale. Purge affected CDN entries before routing traffic.

A page or layout loader that reads `ctx.request` makes its render private, including when the page declares `vary`. Loaders that use only keyed params and query data can still use shared ISR.

## How the generated entry wires `cache`

`vura build` passes the non-secret `cache` fields from `vura.config` into the generated server entry (`dist/server/entry.js`) as build-time literals: `store`, `dir`, `maxEntries`, and `cdn.provider` / `cdn.zoneId` / `cdn.serviceId`.

**Secrets are never serialized into the build artifact.** `cache.revalidateSecret` and `cache.cdn.apiToken` are always read from the environment when the server starts — set `VURA_REVALIDATE_SECRET` and `VURA_CDN_API_TOKEN` on the server process. If either field holds a value in `vura.config` at build time, the build prints a warning and ignores the value.

**`store: 'redis'` is a build error.** A redis store needs a live client instance, which cannot be serialized into a generated file. Use the programmatic path instead — `createVuraCache({ store: 'redis', redisClient })` with `startVuraServer()` in your own server entry. The generated entry supports `memory` and `filesystem`.

**A relative `cache.dir` resolves from the server process cwd.** The value passes through verbatim; with the generated `dist/Dockerfile` (`WORKDIR /app`), the default `.vura/cache` lands at `/app/.vura/cache`. Use an absolute path (or mount a volume at the relative location) if the cache should live elsewhere.

## Full example

```ts
// vura.config.ts
import { defineConfig } from '@celsian/vura-core/config';

export default defineConfig({
  pages: {
    dir: 'site/pages',
    defaultMode: 'server',
  },
  api: {
    dir: 'services',
    defaultKind: 'serverless',
    bodyLimit: 5 * 1024 * 1024, // accept uploads up to 5 MiB
  },
  cache: {
    store: 'filesystem',
    dir: '.vura/cache',
    // revalidateSecret / cdn.apiToken: do NOT put secrets here. The generated
    // entry reads VURA_REVALIDATE_SECRET / VURA_CDN_API_TOKEN at runtime.
  },
});
```

## Adapter-specific config

When using `@celsian/vura-adapter-lambda` or `@celsian/vura-adapter-cloudflare`, the adapter factory is assigned to the `adapter` key. See the [Adapters reference](/reference/adapters/) for install instructions and config snippets.
