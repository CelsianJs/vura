<!-- description: Preview unpublished CMS content with a signed, expiring draft cookie in Vura, then return to the published site. -->
# Draft mode

Give an editor a temporary preview of unpublished content without changing the public URL. Your app authenticates the editor and fetches the content. Vura issues and verifies a signed cookie and provides an explicit way out of preview.

## Start a preview

Use a dedicated random signing secret of at least 32 characters. Keep it on the server, separate from the CMS access token and your login session key. The examples use Node environment variables; on Workers supply the same secret from a server-side binding.

```ts
// src/api/preview.ts
import { enableDraft, type VuraRequest } from '@celsian/vura-core';
import { authorizePreview } from '../cms.js';

export async function POST(req: VuraRequest) {
  // Your code verifies the editor, CSRF protection and the requested story.
  const story = await authorizePreview(req);
  if (!story) return new Response('Forbidden', { status: 403 });

  return enableDraft(
    { secret: process.env.DRAFT_SECRET!, maxAge: 900 },
    '/stories/' + encodeURIComponent(story.slug),
  );
}
```

`enableDraft(options, redirectTo = '/')` returns a Web `Response`. Return it from the route. The browser stores the cookie and follows a `303` with a GET. The redirect must be a local path beginning with one slash. Absolute URLs, network paths such as `//other.example` and ambiguous paths such as `/.//other.example` throw. Prefer a path built from a validated CMS record to a caller-supplied return URL.

`DraftOptions.maxAge` sets the lifetime **at issuance**, in whole seconds from 1 to 86,400. The default is 3,600. Vura signs the expiry with HMAC-SHA-256 and checks it on the server, even if a client keeps sending the cookie.

## Read the grant

```ts
// src/pages/stories/[slug].tsx — server loader
import { isDraftMode, type LoaderContext } from '@celsian/vura-core';
import { getStory } from '../../cms.js';

export const page = { mode: 'server' };

export async function loader(ctx: LoaderContext) {
  const draft = isDraftMode(ctx.request, { secret: process.env.DRAFT_SECRET! });
  const story = await getStory(ctx.params.slug, { draft });
  if (!story) throw ctx.notFound();
  return { title: story.title, body: story.body, draft };
}
```

`isDraftMode(request, options)` reads Web `Headers` or a Node-style headers record. It returns `false` when the request is absent, the cookie is missing, malformed or expired, or the signature doesn't match. A missing or short signing secret is a configuration error and throws.

The cookie grants **site-wide preview**, not identity or per-story permissions. If access differs between editors or stories, check those permissions in the loader too. Only return data the browser may see: [loader results](/reference/data-fetching) are serialized into the page.

Use a server page for previews. A prerendered file cannot check a visitor's cookie. Vura bypasses the page cache when the draft cookie is present, but **only verification authorizes a draft read**. Apply the same bypass to any upstream CDN and keep preview results out of shared CMS and application caches.

## Leave preview

```ts
// src/api/exit-preview.ts
import { disableDraft } from '@celsian/vura-core';

export function POST() {
  return disableDraft('/');
}
```

Post a form to `/api/exit-preview` to clear the cookie. Both redirects send `Cache-Control: private, no-store`. The cookie name is exported as `DRAFT_COOKIE_NAME` (`__Host-vura-draft`); it uses `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/` and no `Domain`. Use HTTPS and the same host for entry, preview and exit.

`disableDraft(redirectTo = '/')` sets `Max-Age=0`. It removes the browser's cookie, not copies of a signed grant. Those expire at the original deadline. Rotating the signing key invalidates all outstanding grants.
