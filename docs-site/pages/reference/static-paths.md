<!-- description: Prerender dynamic static and hybrid pages from a list of params at build time. -->
# Static paths

Export `getStaticPaths()` from a dynamic `static` or `hybrid` page to choose
which URLs `vura build` writes. For example, this page builds two posts:

```tsx
// src/pages/posts/[slug].tsx
import { useLoaderData, type LoaderContext } from '@celsian/vura-core';

export const page = { mode: 'static' };

export async function getStaticPaths() {
  return {
    paths: [{ params: { slug: 'welcome' } }, { params: { slug: 'release' } }],
    fallback: false,
  };
}

export function loader({ params, url }: LoaderContext) {
  return { title: params.slug, canonicalPath: url };
}

export default function Post() {
  const post = useLoaderData<typeof loader>();
  return <main><a href={post.canonicalPath}>{post.title}</a></main>;
}
```

The build writes `dist/static/posts/welcome/index.html` and
`dist/static/posts/release/index.html`. Set the mode explicitly: a page with
a `loader` and no mode normally becomes a [server page](/reference/page-modes).

## Paths and params

`getStaticPaths` can be synchronous or asynchronous. Return an object with a
`paths` array. Each entry supplies exactly the names in the route. Use
decoded values, not percent-encoded strings.

- `[id]` takes one nonempty string or finite number. Loaders and components
  receive strings, so `{ id: 42 }` becomes `{ id: '42' }`.
- `[...rest]` takes a slash-separated string or a nonempty array of segments.
  For `src/pages/docs/[...rest].tsx`, `{ params: { rest: ['setup', 'first steps'] } }`
  builds `/docs/setup/first%20steps` and supplies `params.rest === 'setup/first steps'`.
- Empty segments, traversal, backslashes, query strings, fragments, encoded
  separators and reserved file names fail the build. Duplicate outputs and
  collisions with literal pages are errors, including case-only differences.
  Keep generated URLs clear of public files and framework paths such as
  `/api/*`, `/_then/*`, `/__vura/*` and `/__tasks/*`.

## Build and hydration

In development, an enumerated URL wins over a matching dynamic server route.
For example, a generated `/posts/welcome` takes priority over `/[locale]/welcome`.
Both development servers may call `getStaticPaths` to resolve those overlaps.
Keep the function read-only. A development server can preview unlisted slugs
on an unambiguous route; only the enumerated files ship.

Route scanning reads source without importing the page. During the build,
Vura calls `getStaticPaths()` once per dynamic page, even when it reuses a
cached module bundle. The built manifest lists the concrete URLs. Removing
an entry removes its HTML on the next successful build. An empty array
emits no pages. Without the export, the build warns and skips the route.

For each URL, [page and layout loaders](/reference/data-fetching) receive
the matched `params`, the URL pathname as `url`, an empty `query`, and no
`request`. The page and layout components receive `params` as a prop.
Use `mode: 'hybrid'` to hydrate those same props and loader values in the
browser. All URLs of the page share one browser entry. Treat anything
returned from a loader as public.

Omit `fallback` or set it to `false`. An unlisted URL has no generated file
and normally returns 404. The build rejects `true` and `'blocking'`: use
`mode: 'server'` for a route that must render new paths on demand.
