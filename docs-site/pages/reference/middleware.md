<!-- description: Guard pages, APIs and files, redirect a browser or rewrite a request internally in src/middleware.ts. -->
# Middleware

Middleware runs before application requests reach a static file, API route, or page. It is one file, `src/middleware.ts`, and it is the place for the things that are true of many routes at once. An auth guard. A request id. A security header. A maintenance-mode switch.

Framework control endpoints are excluded, including `/__vura/action` and the
task admin API. A page guard does not authenticate an action call: protected
[server actions](/reference/actions) require their own caller and ownership
checks, or an authenticated API route with access to the request.

```ts
// src/middleware.ts
import { readSession, type MiddlewareContext } from '@celsian/vura-core';
import { session } from './session.js';

export const config = {
  matcher: ['/dashboard/:path*', '/settings'],
};

export default function middleware(ctx: MiddlewareContext) {
  if (typeof readSession(ctx.request, session)?.userId !== 'string') {
    return ctx.redirect('/login');
  }
}
```

`readSession` verifies the signed cookie that [`cookieSession`](/reference/auth#protected-pages) wrote. Testing only whether a cookie is present (`ctx.cookies.has('vura_session')`) lets anyone in who sends a cookie with that name. [Auth](/reference/auth#protected-pages) has the whole flow: login, guard, loader and logout.

Vura discovers the file automatically. There is nothing to register.

---

## The contract

**Return a `Response` and it is the answer.** Nothing else runs: no route, no page, no static file.

**Return nothing and the request carries on.** Anything you set on `ctx.headers` is merged onto whatever the route eventually produces, including static files and prerendered pages.

**Return `ctx.rewrite('/other')` to route internally.** The browser keeps its URL. Vura checks the destination against the same matcher before serving it. There is no `next()` to call.

```ts
export default function middleware(ctx: MiddlewareContext) {
  ctx.headers.set('x-request-id', crypto.randomUUID());   // continues, header applied
  if (isBanned(ctx.request)) return ctx.deny(403);        // stops here
}
```

---

## `MiddlewareContext`

```ts
interface MiddlewareContext {
  request: Request;                            // the incoming request
  url: URL;                                    // parsed
  pathname: string;                            // url.pathname
  params: Record<string, string>;              // captured by the matcher
  query: Record<string, string | string[]>;    // parsed query string
  cookies: MiddlewareCookies;                  // get(name) / has(name)
  headers: Headers;                            // merged onto the response
  redirect(to: string, status?: number): Response;   // default 307
  rewrite(to: string | URL): MiddlewareRewrite;      // same origin, no redirect
  deny(status?: number, body?: string): Response;    // default 403
}
```

`redirect()` and `deny()` **return** a response for you to return, so the exit is visible at the call site:

```ts
if (!session) return ctx.redirect('/login');       // 307 by default
if (!session) return ctx.redirect('/login', 302);  // or say which
if (!admin) return ctx.deny();                     // 403, empty body
if (!admin) return ctx.deny(401, 'Sign in first');
```

Headers you set before returning one of those come with it, so a request id is still on the redirect.

---

## Internal rewrites

Serve an existing route at a second URL without a round trip. Include both the alias and the protected destination in the matcher:

```ts
// src/middleware.ts
import { readSession, type MiddlewareContext } from '@celsian/vura-core';
import { session } from './session.js';

export const config = { matcher: ['/account', '/dashboard/:path*'] };

export default function middleware(ctx: MiddlewareContext) {
  if (ctx.pathname === '/account') return ctx.rewrite('/dashboard/profile');
  if (!readSession(ctx.request, session)?.userId) return ctx.redirect('/login');
}
```

For `/account?tab=team`, the second pass sees `/dashboard/profile?tab=team` in `ctx.request.url`. Vura recomputes `pathname`, `params` and `query`, keeps response headers set on `ctx.headers`, and routes only if the guard allows it. A destination outside the matcher proceeds without another middleware call. Editing `ctx.url` alone does not change routing.

- Pass a root-relative path or a same-origin HTTP(S) URL. The method and body are preserved. Read a clone if middleware needs the body; dev middleware receives headers only.
- Omitting a query keeps the previous query. An explicit query replaces it; a final `?` clears it.
- Vura rejects foreign origins, credentials, network-path references (`//host`), fragments, framework and task endpoints, ambiguous escapes, repeated separators and direct `index.html` aliases with 400. Use the page path itself. A trailing slash is removed except at the root.
- Repeating a URL or attempting a ninth rewrite returns 508. Scope the rule to the source so it won't rewrite itself.
- Rewrites bypass page ISR reads and writes and send `Cache-Control: private, no-store`. Use a redirect when the browser should navigate to a shareable, independently cacheable address.

See [Locale routing](/reference/i18n) for a language preference example.

---

## The matcher

Without `config.matcher`, middleware runs for every application HTTP request handled by the Node request listener. With one, it runs only for the paths it names. Framework control endpoints remain excluded in either case.

```ts
export const config = {
  matcher: ['/admin', '/team/:id', '/dashboard/:path*', '/assets/*'],
};
```

| Pattern | Matches | Does not match | Captures |
|---|---|---|---|
| `/admin` | `/admin` | `/admin/users`, `/admins` | |
| `/team/:id` | `/team/42` | `/team/42/settings` | `params.id` |
| `/dashboard/:path*` | `/dashboard`, `/dashboard/a/b` | `/dashboards` | `params.path` |
| `/assets/*` | `/assets`, `/assets/app.css` | `/other/app.css` | |

A single string works where you have one pattern: `matcher: '/admin'`.

**Two paths are never matched, whatever you write:** `/__vura/*` (the ISR revalidation webhook) and `/__tasks` (the task admin API). These are the framework's own control surfaces, and an auth guard that 401s your own cache purges is a long afternoon.

---

## Middleware and hooks

Vura has both, and they are for different things.

| | **Middleware** | **[Hooks](/reference/hooks)** |
|---|---|---|
| File | `src/middleware.ts` | `src/api/_hooks.ts` |
| Runs for | matched application HTTP requests for pages, API routes and static files | API routes only |
| Runs when | before routing | around the handler |
| Can stop the request | yes, by returning a `Response` | via `onRequest` |
| Sees the response | no | yes, in `onResponse` |

Use middleware to decide **whether** a request proceeds. Use hooks for what happens **around** an API handler: timing, logging the status code, error reporting.

---

## Where it runs

Middleware runs in `vura dev` and in the Node server `vura build` produces, which covers self-hosted Node, Docker, Fly and Railway.

In [managed functions](/reference/build-output), an incoming request must already reach the pages Worker for a page rewrite. It can render another server page in that same Worker. It cannot switch to a static, API or dedicated route. The individual API functions and the static-file middleware decision cannot redispatch at all. An unsupported rewrite returns a private 501 rather than serving the original path. Use a redirect for cross-function navigation. An alias with no route of its own may never reach the Worker.

For production Node HTTP requests matched by middleware, Vura sends `Cache-Control: private, no-store` on the final response, including static files and redirects. Omitting the matcher makes even public assets private when middleware runs. Limit the matcher to protected paths to retain shared caching elsewhere. Purge previously shared responses for protected paths when deploying this change.

The Node upgrade listener handles WebSocket handshakes outside HTTP middleware. Set the route's browser origin policy and authenticate the peer from its `HotRequest` before exposing application data or registering privileged message handlers.

Cloudflare and Lambda builds reject projects with scanned middleware.

---

## Errors

A middleware that throws produces a 500, logged like any other server error. It does not fail open: a request that hits a broken middleware is not quietly allowed through.

In `vura dev`, a failed middleware load is logged. Standalone dev keeps the previous working generation on a failed rebuild; a request that cannot load its middleware fails closed.
