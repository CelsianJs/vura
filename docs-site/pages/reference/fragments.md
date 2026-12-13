<!-- description: Prerender a public Vura shell, load request-specific What content from an API route, and opt public render results into a bounded cache. -->
# Server fragments

Keep a product page static while showing each visitor their own greeting. Vura prerenders the page with a useful fallback. The browser then makes a **separate GET request** to a Vura API route, which renders a What component for that visitor.

This is not same-request partial prerendering (PPR). The original HTML response never receives another chunk. Each fragment has its own request, authentication and failure handling. For a single response, use a [server page](/reference/page-modes) and [streaming](/reference/streaming) instead.

## A hybrid shell

```tsx
// src/pages/index.tsx
import { ServerFragment } from '@celsian/vura-core';

export const page = { mode: 'hybrid' };

export default function Home() {
  return (
    <main>
      <h1>Store</h1>
      <ServerFragment
        src="/api/greeting"
        fallback={<a href="/account">Open your account</a>}
      />
    </main>
  );
}
```

The fallback and URL are public. Do not put secrets or visitor-specific data in either. After hydration, What loads the fragment with same-origin credentials. Disposing the component aborts its request. Without JavaScript, or if the request or markup fails, the account link stays usable.

## The API route

```ts
// src/api/greeting.ts
import { fragmentResponse, readSession } from '@celsian/vura-core';
import { h } from 'what-framework';

export function GET(req: Request) {
  const session = readSession(req, { secret: process.env.SESSION_SECRET! });
  const name = session?.displayName;
  return fragmentResponse(h('p', null,
    typeof name === 'string' ? `Welcome back, ${name}!` : 'Welcome!',
  ));
}
```

Use the same secret and cookie name as your [session hook](/reference/auth). Authenticate and authorize at the endpoint itself: anyone can request its URL directly. Await any database work in the handler, then give `fragmentResponse` a What node. What renders it synchronously and escapes text. Each response carries `Cache-Control: private, no-store`; there is no default result cache.

Use this path with Vura's own server and API bundles. The separate Lambda and Cloudflare adapters externalize What in their API bundles and do not provide these server helpers.

## A static shell

For `mode: 'static'`, keep the same component and add an explicit browser module. Static pages do not hydrate. Bundle this entry with your browser bundler as `public/fragments.js` **before** building the Vura app:

```ts
// src/fragments.ts
import { loadFragments } from '@celsian/vura-core/client';

void loadFragments();
```

```ts
// src/pages/index.tsx — replace the page export above
export const page = { mode: 'static', scripts: ['/fragments.js'] };
```

`await loadFragments(root = document)` enhances placeholders below the root independently and returns the number replaced. Calling it again retries failed loads. Do not run it on a hydrated tree. A static file host alone cannot serve the API: route `/api/` to Vura on the same origin.

## Fragment content

The reader accepts root-relative `/api/` URLs, rejects redirects and requires a successful `text/html` response marked `X-Vura-Fragment: 1`. It parses a restricted, well-formed XML subset of What HTML and creates fresh What nodes. It never inserts the response as raw HTML or runs component code from the server.

- Elements: `article section div span p strong em b i small time code pre blockquote h1 h2 h3 h4 h5 h6 ul ol li dl dt dd`.
- Attributes: `class title lang dir datetime aria-label`. Style the content with the shell's stylesheet.
- Unsupported markup, including scripts, inline styles, links, forms, images and event handlers, leaves the entire fallback in place. Keep interactive controls in the shell.

## Cache public results explicitly

For output that is identical for every visitor, create a cache once in the API module. Use a key containing every **public** input that changes the output. Never cache session or authorization data here, even with a user ID in the key.

```ts
// src/api/shipping.ts
import { createFragmentCache } from '@celsian/vura-core';
import { h } from 'what-framework';

const shipping = createFragmentCache({ scope: 'public', ttlMs: 60_000, maxEntries: 8 });

export function GET() {
  return shipping.get('domestic', () => h('p', null, 'Domestic shipping takes 2–4 days.'));
}
```

`get(key, render)` accepts a nonblank string and a sync or async producer of a What node. A hit skips the producer and rendering. Concurrent misses for the same key share the pending work while it remains in the cache. Rejections are not stored. Each caller gets a fresh, independently readable response, still `private, no-store` over HTTP.

`ttlMs` is a positive integer in milliseconds. The lifetime resets when rendering finishes, not on reads. The least recently used entry is evicted at capacity (`maxEntries` defaults to 100, includes pending renders, and 0 disables storage). This bounds entry count, not bytes. `shipping.delete(key)` and `shipping.clear()` affect only this instance in this process or isolate. This cache is separate from page ISR, distributed storage and tag revalidation.
