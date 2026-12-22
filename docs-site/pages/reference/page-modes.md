<!-- description: The four Vura page modes, static, server, client and hybrid: when each renders, what the browser receives, and how to choose. -->
# Page modes

Pages live in `src/pages/` by default. The `mode` field of the `page` export controls when rendering happens, what the browser receives, and how Vura's build splits the work.

```ts
export const page = { mode: 'static' };
```

An explicit `page.mode` takes precedence. Vura can infer `'server'` from server-data exports such as `loader`. Other pages without an explicit mode use `pages.defaultMode`, which defaults to `'static'`.

## File names and URLs

Page URLs follow paths relative to `pages.dir`. API URLs follow paths relative to `api.dir`, under `/api/`.

| File | URL |
|---|---|
| `src/pages/index.tsx` | `/` |
| `src/pages/blog/index.tsx` | `/blog` |
| `src/pages/blog/[slug].tsx` | `/blog/:slug`, read as `ctx.params.slug` in a loader |
| `src/pages/docs/[...rest].tsx` | `/docs/*rest`, any number of segments |
| `src/pages/(marketing)/pricing.tsx` | `/pricing`: a folder in parentheses groups files without adding a segment |
| `src/api/orders/[id].ts` | `/api/orders/:id`, read as `req.params.id` |

When several files match a URL, the one with fewer dynamic segments wins and a catch-all comes after every other route. So `src/pages/items/item-03.tsx` answers `/items/item-03` even though `src/pages/items/[id].tsx` matches it too. `vura dev` and the production server rank routes the same way. Standalone development, Vite and the built Node server accept a final slash on page URLs such as `/about/` and API URLs such as `/api/items/`.

## Layouts

A `_layout.tsx` file wraps every page in its folder and in the folders below it. Layouts nest: a page under `src/pages/shop/` renders inside `src/pages/shop/_layout.tsx`, which renders inside `src/pages/_layout.tsx`. A layout is not a page and has no URL of its own.

```tsx
// src/pages/_layout.tsx
import type { VNodeChild } from 'what-framework';

export default function RootLayout({ children }: { children?: VNodeChild }) {
  return (
    <div class="site">
      <nav><a href="/">Home</a> <a href="/shop">Shop</a></nav>
      <main>{children}</main>
    </div>
  );
}
```

```tsx
// src/pages/shop/_layout.tsx
import type { VNodeChild } from 'what-framework';
import { useLoaderData } from '@celsian/vura-core';

export async function loader() {
  return { section: 'Shop' };
}

export default function ShopLayout({ children }: { children?: VNodeChild }) {
  const { section } = useLoaderData<typeof loader>();
  return (
    <section>
      <h2>{section}</h2>
      {children}
    </section>
  );
}
```

- The default export receives the page as `children`. On a `server` page it also receives the matched `params`.
- A layout may export a `loader`, read with `useLoaderData` like a page's. Layout and page loaders run in parallel; see [data fetching](/reference/data-fetching).
- Layouts apply in every page mode: at build time for `static` and `hybrid` pages, per request for `server` pages, and in the browser for `client` pages.
- A folder in parentheses can hold a layout too, so `src/pages/(marketing)/_layout.tsx` wraps only the pages in that group. `layout.tsx` without the underscore also works.

---

## `static`

Rendered at build time to a plain HTML file. No JavaScript is shipped to the browser unless the page imports it explicitly.

**When `vura build` runs:**
```
dist/static/about/index.html    ← self-contained HTML
```
No `_then/` script bundle. The file can be served by any static host with no Node process.

**Hydration:** none. The browser receives HTML and CSS only.

**When to use:** marketing pages, documentation, pricing tables, blog posts from a CMS snapshot — any page whose content does not change between deploys.

```ts
export const page = { mode: 'static' };

export default function About() {
  return <main><h1>About us</h1></main>;
}
```

---

## `server`

Rendered on each request by the Node server (or equivalent). Fresh data on every request.

**When `vura build` runs:**
```
dist/server/entry.js    ← the unified server handles this route at request time
```
No prerendered HTML file for server-mode pages. The server calls What Framework's `createRequestHandler` to render on demand.

**With `revalidate`:** when a `revalidate` value (seconds) is set on the `page` config, what-isr caches the response and stale-while-revalidate serves it. This is ISR.

```ts
export const page = {
  mode: 'server',
  revalidate: 60,          // seconds; omit for pure server-mode (no cache)
  tags: ['posts'],         // array of cache tags; revalidateTag('posts') purges
};

export async function loader({ params }: LoaderContext) {
  return { data: await fetchSomething(params.id) };
}

export default function Post() {
  const { data } = useLoaderData<typeof loader>();
  return <article>{data.title}</article>;
}
```

(`useLoaderData` and the `LoaderContext` type import from `@celsian/vura-core`.)

**`loader` contract:** an exported async function called before rendering on each request (or on a cache miss for ISR). It receives a `LoaderContext` with `params`, `url`, `query` and the `request`, and can throw `ctx.notFound()` or `ctx.redirect()`. The component reads its return value with `useLoaderData()`. [Data fetching](/reference/data-fetching/#loader-server-side-data-fetching) has the full contract, including how loaders run for `static`, `hybrid` and `client` pages. The older `getServerData` export, which passes its result as props, still works as an alias.

**`revalidate` and `tags`:**
- `revalidate: 60` — cache the rendered HTML for 60 seconds, then revalidate in the background (stale-while-revalidate)
- `tags: ['posts', 'featured']` — tag this entry so `revalidateTag('posts')` or `revalidateTag('featured')` purges it on demand. Tags may be an array of strings or a comma-separated string; both are normalized to an array at runtime.
- Combined: `revalidate` controls the background revalidation interval; `tags` enable on-demand purge at any time.

**Without `revalidate`:** the page renders fresh on every request. `Cache-Control: private, no-store` is set by What Framework's request handler — Vura does not override it.

### Request-specific data and cache variants

Prefer `mode: 'server'` without `revalidate` for authenticated or personalized
pages. With `revalidate`, public output can be cached. Reading `ctx.request`
in any page or layout loader makes that render private and prevents an ISR write,
even when every header it reads appears in `vary`. Repeated requests rerun the loader.

When an origin-cached page intentionally varies by a request header or cookie,
declare every source that affects its output:

```ts
export const page = {
  mode: 'server',
  revalidate: 60,
  vary: ['cookie:session', 'accept-language'],
};
```

`vary` accepts a string or an array of strings. Cookie sources use
`cookie:<name>`; header sources use the header name or `header:<name>`. For cacheable renders,
these declarations separate origin entries. Varied responses send `Cache-Control: private,
no-store` with `Vary`, so a shared CDN must not store them. Ordinary query
parameters participate in the cache key, including the order of repeated values.
Tracking parameters (`utm_*`, `fbclid`, `gclid`, `_`, `mc_cid`, `mc_eid`) are
excluded: do not make cached output or identity depend on them. `query:<name>`
is not a supported `vary` source. An omitted, null or empty-array declaration
means no variants. Other unsupported declaration shapes or source kinds bypass
caching rather than silently sharing a render. This policy
does not authenticate a caller: loaders must still verify access to protected
data before returning it.

On upgrade, clear or isolate any persistent ISR entries created before this
policy was preserved. Previously shared entries cannot be reconstructed into
their original user-specific variants.

**Hydration:** none. Server-rendered HTML arrives complete. If you need client-side interactivity on a server-rendered page, use `hybrid` instead.

**When to use:** pages that need data from a database or API, pages with per-user content, any page where content changes between deploys.

**Streaming:** add `streaming: true` and the page sends its `<head>` and
everything above the first `<Suspense>` boundary before the body has finished
rendering. Worth it when a page waits on something slow and the shell is cheap.
It cannot be combined with `revalidate`: a streamed response skips the ISR cache.
See [Streaming](/reference/streaming).

---

## `client`

A client-only shell. The server emits a minimal HTML page with an `#app` div; the page component is bundled for the browser and mounts client-side.

**When `vura build` runs:**
```
dist/static/dashboard/index.html        ← shell HTML with #app and <script>
dist/static/_then/pages/dashboard.js    ← bundled client entry
```

The HTML file contains `<div id="app">Loading...</div>` until the browser boots the component and calls `mount()`. The generated client entry (from `generateClientPageEntry`) does this automatically — no manual mount call needed.

**Hydration:** client mounts fresh (no prerendered content to attach to).

**When to use:** fully interactive dashboards, authenticated pages, canvas/WebGL apps, anything that cannot be server-rendered. Every route under this page loads the framework JS.

```ts
export const page = { mode: 'client' };

export default function Dashboard() {
  // useState, useEffect, event handlers all work here
  return <main>...</main>;
}
```

---

## `hybrid`

Prerendered at build time _and_ hydrated in the browser. The server emits a fully-rendered HTML file; the browser then attaches the component to that DOM and makes it interactive.

**When `vura build` runs:**
```
dist/static/landing/index.html          ← prerendered HTML (same content as static)
dist/static/_then/pages/landing.js      ← hydration entry
```

The generated client entry calls `hydrate()` instead of `mount()`, attaching to the existing DOM without discarding it.

In production, hybrid pages are served by the unified server's static layer: the prerendered HTML and the hydration bundle both live under `dist/static/`, and the server returns them like any other static file (this is verified end-to-end by the self-host audit, assertion A12). The HTML is re-generated on each build, not on each request — for per-request rendering, use `server` mode.

**Known limitation — dynamic params:** a hybrid page whose route contains dynamic params (`:param` or `*rest`) has no per-request SSR — only the literal pattern path is prerendered, so param-bearing requests have nothing to serve. If such a page is present, `vura build` emits:

```
[vura] hybrid pages with dynamic params are not SSR'd at runtime — only the literal prerendered path is served (use mode: 'server' for per-request rendering): src/pages/post.tsx
```

Concrete-path hybrid pages (e.g. `/landing`) do not warn — they work end-to-end.

**When to use:** pages that benefit from both prerendered HTML (SEO, initial paint) and client-side interactivity (animations, reactive state). Good for landing pages with interactive sections.

---

## Document language and direction

Every mode writes `<html lang="en">` unless the page says otherwise. Set `lang` and `dir` on the `page` export to change them:

```ts
export const page = { mode: 'static', title: 'مرحبا', lang: 'ar', dir: 'rtl' };
```

| Field | Default | Written as |
|---|---|---|
| `lang` | `'en'` | `<html lang="…">`, HTML-escaped |
| `dir` | not written | `<html dir="…">`, only for `'ltr'`, `'rtl'` or `'auto'`, in any case |

Both apply to static, server, streamed, client and hybrid pages. They are per page: a layout does not set them for the pages under it.

---

## Choosing a mode

| Need | Mode |
|---|---|
| No JavaScript, pure content | `static` |
| Data from a database or API at request time | `server` |
| ISR (stale content is fine, purge on mutation) | `server` + `revalidate` + `tags` |
| Fast first byte while waiting on slow data | `server` + `streaming` |
| Fully interactive, authenticated | `client` |
| Prerendered for SEO + client-side interactivity | `hybrid` |

## Who serves what in production

The unified Node server (`dist/server/entry.js`) dispatches application HTTP requests through these layers in order. The table shows caching for paths outside the middleware matcher. A matched path sends `private, no-store` across all four layers, including assets and redirects.

| Order | Layer | Serves | Cache-Control |
|---|---|---|---|
| 1 | `dist/public/` | user assets copied from `public/` | `public, max-age=0, must-revalidate` (set with `static.publicCacheControl`) |
| 2 | API routes | `/api/*` and `/__vura/*` (Celsian app) | per-route |
| 3 | `dist/static/` | prerendered pages + `_then/` bundles (with `index.html` fallback) | `public, max-age=0, must-revalidate`; content-hashed `_then/pages/*.<hash>.js` bundles get `public, max-age=31536000, immutable` |
| 4 | SSR pages handler | `server`-mode pages, rendered per request | `private, no-store`, or ISR headers with `revalidate` |

The static layers send the brotli or gzip copy generated by `vura build` when the request's `Accept-Encoding` allows it (the highest q-value wins, brotli on a tie), with `Content-Encoding` and `Vary: Accept-Encoding`. Public variants are stored in `dist/precompressed-public`. A request for an authored `.br` or `.gz` download serves its original bytes. See `build.precompress` in the [config reference](/reference/config/).

Every static file carries a weak `ETag` (from its size and modification time, different for each encoding) and `Last-Modified`, and a request with a matching `If-None-Match` or `If-Modified-Since` gets a `304 Not Modified` with no body. So revalidating an unchanged `robots.txt` or favicon costs one small request, and an edited one is picked up after a redeploy.

Per mode, that means:

| Mode | Served in production by | Rendered |
|---|---|---|
| `static` | static layer (3) — `dist/static/<path>/index.html` | at build time |
| `client` | static layer (3) — shell HTML + `_then/pages/*.js` bundle | in the browser (`mount()`) |
| `hybrid` | static layer (3) — prerendered HTML + `_then/pages/*.js` bundle | at build time, hydrated in the browser (`hydrate()`) |
| `server` | SSR pages handler (4) | per request (eligible public renders can use ISR with `revalidate`) |

This dispatch order is locked in by the self-host audit (`tests/self-host-audit/`, assertions A10–A12): one booted entry serves a static `/`, a client shell + bundle, and a prerendered hybrid page, alongside the API/ISR/WebSocket/task assertions A0–A9.

## Preload a hero image

Set `page.imagePreloads` on the page that needs the image. Vura emits a high-priority `<link rel="preload" as="image">` in the document head, including on streamed and Worker-rendered pages. It does not add a client script. The hint only starts a download; keep the image and its alt text in the page.

```tsx
export const page = {
  mode: 'server',
  imagePreloads: [{
    srcset: '/images/hero-480.webp 480w, /images/hero-960.webp 960w',
    sizes: '(min-width: 960px) 960px, 100vw',
    media: '(min-width: 768px)',
  }],
};

export default function Home() {
  const hero = page.imagePreloads[0];
  return <img src="/images/hero-960.webp" srcset={hero.srcset} sizes={hero.sizes}
    width="960" height="640" fetchpriority="high" alt="The studio at sunrise" />;
}
```

Use literal values so the build can validate them. For a single image or a video poster, use `imagePreloads: [{ href: '/images/poster.jpg' }]`. For responsive images, supply `srcset` and `sizes` together, without `href`. Match the rendered image's candidate list and sizes exactly. Only origin-relative paths starting with one slash and distinct positive integer width descriptors such as `480w` are supported. Encode spaces and commas in paths.

The optional `media` condition restricts the **preload**, not what the image itself fetches. Omit it for an always-visible hero. Avoid preloading offscreen images; each distinct hint competes with critical resources. Identical hints on a page are emitted once. With no hints the document markup is unchanged.

## Document shell escaping

When Vura wraps prerendered and server-rendered pages in its HTML document shell (`documentShell`), all metadata and asset references are escaped by default:

- Page `<title>`, stylesheet `href`, `<script type="module" src>`, and `<link rel="modulepreload" href>` attributes are HTML-escaped.
- `<meta>` attribute names are validated against a strict identifier pattern (invalid attribute names throw) and all values are HTML-escaped.
- Inline `<style>` blocks escape closing `</style` sequences (`<\/style`) so style strings cannot break out of the tag.

## Build output summary

```
dist/
  static/                  static, client, and hybrid pages
    about/index.html
    dashboard/index.html   (client: shell only)
    landing/index.html     (hybrid: prerendered + hydration bundle)
    _then/pages/
      dashboard.<hash>.js  (content-hashed client bundle)
      landing.<hash>.js    (content-hashed hybrid hydration bundle)
  precompressed-public/    generated .br/.gz copies for public/ assets
  server/
    entry.js               unified server handles server-mode pages at request time
  manifest.json
  Dockerfile               emitted only when hot routes are present
  fly.toml                 emitted only when hot routes are present
```
