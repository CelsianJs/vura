<!-- description: Authentication helpers in @celsian/vura-core: signed cookie sessions for browser logins and JWT for stateless API tokens. -->
# Auth

Vura ships two authentication helpers from `@celsian/vura-core`: **signed cookie sessions** for stateful, browser-based logins, and **JWT** helpers for stateless bearer-token APIs. Both are thin, dependency-light building blocks — you own the login logic.

> **`cookieSession` runs everywhere. `jwt` and `createJWTGuard` are Node-only.**
>
> `cookieSession` signs with a portable HMAC-SHA-256 that needs no Node built-ins, so it works unchanged on the hot server, on Cloudflare Workers and in a Lambda function, including in `src/api/_hooks.ts`. Signatures are identical across all three, so a session cookie issued by one is accepted by the others and cookies issued before this change stay valid.
>
> `jwt` and `createJWTGuard` come from `@celsian/jwt`, which imports `@celsian/core`, and that package's root is a Node HTTP server. Importing either from a file the Cloudflare or Lambda adapter bundles (an `src/api/` route, or `src/api/_hooks.ts`) still fails the build with `No matching export in "vura-core-runtime-shim:@celsian/vura-core"`. They work on the hot server and anywhere else Node runs. On a Worker, verify tokens with a Web Crypto library such as `jose` directly.

---

## Cookie sessions

`cookieSession()` returns an `onRequest` hook that populates `req.session` with a signed, auto-persisted cookie. Register it in your [global hooks file](/reference/hooks) so it runs on every request.

```ts
// src/api/_hooks.ts
import { cookieSession } from '@celsian/vura-core';

export const onRequest = [
  cookieSession({ secret: process.env.SESSION_SECRET! }),
];
```

Now any route can read and write `req.session`. The cookie is committed automatically when the response is built — you never set a `Set-Cookie` header yourself:

```ts
// src/api/login.ts
import type { CelsianRequest, CelsianReply, SessionData } from '@celsian/vura-core';

export function POST(req: CelsianRequest, reply: CelsianReply) {
  (req.session as SessionData).userId = '123'; // write session state
  return reply.json({ ok: true });             // Set-Cookie emitted automatically
}
```

```ts
// src/api/me.ts
import type { CelsianRequest, SessionData } from '@celsian/vura-core';

export function GET(req: CelsianRequest) {
  return { userId: (req.session as SessionData).userId ?? null };
}
```

Hooks in `src/api/_hooks.ts` run for API routes only. Pages and middleware read the session with [`readSession`](#protected-pages).

`Set-Cookie` is emitted only when the session **changed** — an unchanged session adds no header. To log out, clear the fields you set (e.g. `req.session = {}` via reassigning keys) so the session differs from what came in.

### Options

```ts
cookieSession(opts: CookieSessionOpts)
```

| Option | Type | Default | Effect |
|---|---|---|---|
| `secret` | `string` | — (required) | HMAC-SHA-256 signing secret. Must be **≥ 32 characters** — a shorter secret throws immediately at startup. |
| `cookieName` | `string` | `'vura_session'` | Name of the session cookie. |
| `cookie` | `CookieOptions` | see below | Cookie attributes, merged over the defaults `{ httpOnly: true, sameSite: 'lax', path: '/', secure: true }`. Pass `maxAge` for expiry. |

**`secure` defaults to `true`,** which matters on a plain-HTTP dev server: the browser accepts a `Secure` cookie over `http://localhost` and then never sends it back, so the session appears to reset on every request. Pass `cookie: { secure: false }` when you are serving plain HTTP.

Generate a secret with:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### How it works

- The session is **signed, not encrypted**. Contents are HMAC-verified on read, so a tampered or forged cookie is rejected and yields a fresh empty session — but the data is readable by the client. **Never store secrets in the session.**
- Keep sessions small — **under 4 KB total**. A larger serialized cookie logs a warning.
- No expiry by default: a session is valid until you rotate `secret`. Pass `cookie.maxAge` (seconds) for a fixed lifetime.
- Prototype-poisoning keys (`__proto__`, `constructor`, `prototype`) are stripped on both read and write.
- An incoming cookie value over 4096 bytes is not verified and yields a fresh session. No browser sends one.

> **Raw `Response` returns preserve headers and `Set-Cookie`.** Session cookies committed by `cookieSession` and headers written through `reply.header()` are merged onto plain-object returns, string returns, `reply.json` / `reply.html` / `reply.send`, and raw `new Response(...)` returns alike across the Node server, `dist/functions/`, Cloudflare Workers, and AWS Lambda. A response's own `Content-Type` and existing `Set-Cookie` headers are preserved rather than overwritten.

---

## Protected pages

`readSession(request, options)` reads the session `cookieSession` wrote, from anywhere that has the request: `src/middleware.ts`, a page or layout loader, an API route. A [server action](/reference/actions) receives no request, so it cannot read the session; check the caller in an API route instead. It verifies the signature with the same secret and returns the session data, or `null` when there is no session cookie or it does not verify. A forged, tampered, unsigned or oversized cookie, or one signed with another secret, reads as `null`.

Checking only that a `vura_session` cookie is present protects nothing: `curl -H 'cookie: vura_session=forged'` passes that check. Always read the session through `readSession`.

It uses the same portable HMAC as `cookieSession`, so it works on the Node server, in `vura dev`, in the generated function entry, on Lambda and on Cloudflare Workers.

A complete protected page takes five files.

**1. One options object.** `cookieSession` and `readSession` must agree on the secret and the cookie name, so give both the same object:

```ts
// src/session.ts
export const session = {
  secret: process.env.SESSION_SECRET!,
  cookie: { secure: process.env.NODE_ENV === 'production' },
};
```

```ts
// src/api/_hooks.ts
import { cookieSession } from '@celsian/vura-core';
import { session } from '../session.js';

export const onRequest = [cookieSession(session)];
```

**2. Log in.** Check the credentials however your app does, then write the user id into the session:

```ts
// src/api/login.ts
import type { CelsianRequest, CelsianReply, SessionData } from '@celsian/vura-core';
import { verifyPassword } from '../users.js'; // your own lookup

export async function POST(req: CelsianRequest, reply: CelsianReply) {
  const { email, password } = req.parsedBody as { email?: string; password?: string };
  const user = await verifyPassword(email ?? '', password ?? '');
  if (!user) return reply.status(401).json({ error: 'Invalid email or password' });
  (req.session as SessionData).userId = user.id;
  return reply.json({ ok: true });
}
```

**3. Guard the routes.** Middleware runs before the page renders, so a visitor without a verified session never reaches it:

```ts
// src/middleware.ts
import { readSession, type MiddlewareContext } from '@celsian/vura-core';
import { session } from './session.js';

export const config = { matcher: ['/account', '/account/:path*'] };

export default function middleware(ctx: MiddlewareContext) {
  if (typeof readSession(ctx.request, session)?.userId !== 'string') {
    return ctx.redirect(`/login?next=${encodeURIComponent(ctx.pathname)}`);
  }
}
```

**4. Read the user in the page loader.** The loader checks again, so the page stays safe if the matcher is ever narrowed:

```tsx
// src/pages/account/index.tsx
import { readSession, useLoaderData, type LoaderContext } from '@celsian/vura-core';
import { session } from '../../session.js';
import { findUser } from '../../users.js';

export const page = { mode: 'server', title: 'Account' };

export async function loader(ctx: LoaderContext) {
  const userId = readSession(ctx.request, session)?.userId;
  const user = typeof userId === 'string' ? await findUser(userId) : null;
  if (!user) throw ctx.redirect('/login');
  return { name: user.name };
}

export default function Account() {
  const { name } = useLoaderData<typeof loader>();
  return <h1>Signed in as {name}</h1>;
}
```

A loader that calls `readSession` reads `ctx.request`, and reading the request makes the render private: the page is sent with `Cache-Control: private, no-store` and is never stored in the ISR cache, even on a page with `revalidate`. One visitor's session-derived HTML is never served to another. A `static` page's loader runs at build time with no request, so `readSession` returns `null` there.

**5. Log out.** Remove the user id. The session cookie is rewritten without it, so the guard above sends the visitor to `/login` again:

```ts
// src/api/logout.ts
import type { CelsianRequest, CelsianReply, SessionData } from '@celsian/vura-core';

export function POST(req: CelsianRequest, reply: CelsianReply) {
  delete (req.session as SessionData).userId;
  return reply.json({ ok: true });
}
```

A signed-out visitor still carries a valid, empty session, so check for the field you wrote (`userId`), not only for a non-null result.

### `readSession` reference

```ts
readSession(
  request: { headers: Headers | Record<string, string | string[] | undefined> } | null | undefined,
  opts: { secret: string; cookieName?: string },
): SessionData | null
```

| Option | Default | Effect |
|---|---|---|
| `secret` | (required) | The `cookieSession` secret. Fewer than 32 characters throws, as it does for `cookieSession`. |
| `cookieName` | `'vura_session'` | The `cookieSession` cookie name. |

`SessionData` is `Record<string, unknown>` with a null prototype; `__proto__`, `constructor` and `prototype` keys are dropped. Cookie values over 4096 bytes are rejected without being verified, since no browser sends one.

---

## JWT

For stateless APIs authenticated by a `Bearer` token rather than a cookie, `@celsian/vura-core` re-exports the JWT helpers from `@celsian/jwt`:

```ts
import { jwt, createJWTGuard } from '@celsian/vura-core';
```

| Export | Purpose |
|---|---|
| `jwt({ secret, algorithms? })` | A plugin that decorates the app with `app.jwt.sign()` / `app.jwt.verify()`. Register it on a programmatic app: `app.register(jwt({ secret }))`. |
| `createJWTGuard(options?)` | A hook that verifies the `Authorization: Bearer <token>` header and populates `req.user` with the decoded payload. Pass `{ secret }` explicitly, or omit it to read the secret from a registered `jwt` plugin. |

Guarding routes with an explicit secret works as a global `onRequest` hook — the same convention as `cookieSession`:

```ts
// src/api/_hooks.ts
import { createJWTGuard } from '@celsian/vura-core';

export const onRequest = [
  createJWTGuard({ secret: process.env.JWT_SECRET! }),
];
```

Verified requests then expose the token payload on `req.user`. Signing tokens (`app.jwt.sign(...)`) and the plugin-registration form require direct access to the underlying app — see the [Programmatic server](/reference/server) reference for building an app with `createApiApp` / `createApp`.

> **Cookie session or JWT?** Use **cookie sessions** for classic web apps where the browser is the client (login form, server-rendered pages). Use **JWT** for machine-to-machine APIs and mobile clients that send a bearer token. They can coexist.

---

## Constant-time token verification and `VURA_*` auth env vars

Internal framework auth surfaces compare secrets in constant time using `timingSafeStringEqual` (exported from `@celsian/vura-core`), which hashes both inputs with SHA-256 before `crypto.timingSafeEqual` so comparison timing never depends on secret length:

- **Task admin (`/__tasks`):** checks `Authorization: Bearer <secret>` against `VURA_TASK_SECRET` (with legacy `THEN_TASK_SECRET` supported as a fallback) across the production Node server, `vura dev`, and the Vite plugin. Path matching is exact (`/__tasks` and `/__tasks/...`), so unrelated paths such as `/__tasks-other` do not enter task admin auth.
- **Local admin dashboard (`vura admin`):** checks the per-session token in constant time via `X-Vura-Admin-Token` (legacy `X-Then-Admin-Token` is still accepted) and binds strictly to loopback addresses.
