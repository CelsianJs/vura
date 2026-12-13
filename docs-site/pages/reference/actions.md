<!-- description: Use server actions in Vura from JavaScript or submit a server-rendered form without JavaScript. -->
# Server actions

A file under `src/actions/` runs on the server. Import a named function to call
it over JSON, or [define a form action](#forms-without-javascript) for a native
HTML submission.

```ts
// src/actions/todos.ts
import { db } from '../lib/db.js';

export async function addTodo(text: string) {
  const todo = await db.todos.insert({ text });
  return todo;
}
```

```tsx
// src/pages/index.tsx
import { addTodo } from '../actions/todos.js';

export const page = { mode: 'hybrid', title: 'Todos' };

export default function Todos() {
  return <button onClick={() => addTodo('milk')}>Add</button>;
}
```

No endpoint to write, no fetch to hand-roll, no
route to keep in sync with a client call site. The import is type-checked
against the real function, so renaming an argument is a compile error at the
call site rather than a 400 at runtime.

---

## What the browser actually gets

Not the module. During the build, any import that lands in `src/actions/` is
replaced with a generated stub before the bundler opens the file:

```js
export function addTodo(...args) {
  return callAction('todos#addTodo', args);
}
```

The real module is never read for a browser bundle, so a database URL, an API
key or a `node:fs` import inside an action file cannot reach the client through
any path: not through a constant, not through a transitive import, not by
accident. This is the reason actions live in their own directory rather than
being marked with a directive inside a page file: the boundary is a location,
which is easy to see and impossible to get half-right.

The server bundle imports the real module, and that import is what registers
the action. An action file that nothing builds is not a live endpoint.

---

## Naming

An action's id is its file path plus its export name:

| File | Export | Id |
|---|---|---|
| `src/actions/todos.ts` | `addTodo` | `todos#addTodo` |
| `src/actions/admin/users.ts` | `ban` | `admin/users#ban` |

Ids are derived, not generated, so they are stable across builds and readable
in a network tab. Renaming a file or an export changes the id, which is the
correct behaviour: it is a different function.

Use **named** exports. Functions are JSON actions. Only a
`defineFormAction(...)` export can receive a native form submission. Ordinary
constants and schemas are not callable.

---

## Forms without JavaScript

Use a server page for a form that works before JavaScript loads or with it
disabled. The handler receives `FormData` and the request's `method`, `url` and
`headers`. Check the caller before writing anything. This example uses the
same [signed session options](/reference/auth#protected-pages) as the login route.

```ts
// src/actions/todos.ts
import { badRequest, defineFormAction, readSession, unauthorized } from '@celsian/vura-core';
import { db } from '../lib/db.js';
import { session } from '../session.js';

export const save = defineFormAction({ redirectTo: '/todos' }, async (fields, request) => {
  const userId = readSession(request, session)?.userId;
  if (typeof userId !== 'string') throw unauthorized('Please sign in');
  const text = fields.get('text');
  if (typeof text !== 'string' || !text.trim()) throw badRequest('Enter a todo');
  await db.todos.insert({ userId, text: text.trim() });
});
```

```tsx
// src/pages/todos.tsx
import { actionFormToken, useLoaderData, type LoaderContext } from '@celsian/vura-core';

export const page = { mode: 'server' };

export function loader({ request }: LoaderContext) {
  return { csrf: actionFormToken(request) };
}

export default function Todos() {
  const { csrf } = useLoaderData<typeof loader>();
  return (
    <form method="post" action="/__vura/action">
      <input type="hidden" name="_action" value="todos#save" />
      <input type="hidden" name="_csrf" value={csrf} />
      <label>New todo <input name="text" required /></label>
      <button type="submit">Add</button>
    </form>
  );
}
```

The loader issues or reuses a per-browser token. The page is served with
`Cache-Control: private, no-store`. Do not put a token into prerendered HTML.
The browser sends the hidden token and its matching `HttpOnly` cookie on POST.
The form cookie is separate from the JSON token cookie, so a JavaScript call
doesn't invalidate an open form.

Send exactly one `_action` and one `_csrf`. Vura removes both before calling the
handler. Use `fields.getAll(name)` for repeated values. The default URL encoding
and `enctype="multipart/form-data"` are supported. The entire encoded form,
including files, must fit within 1 MiB and any smaller `api.bodyLimit`.

On success the browser gets **303 See Other** and follows `redirectTo` with a
GET. Refreshing that page does not resubmit the form. Use a root-relative path
such as `/todos?saved=1#latest`; Vura rejects external destinations. Neither
posted fields nor the handler's return value chooses the redirect. A thrown
4xx `HttpError` returns its message as plain text without redirecting.
Unexpected failures return a generic 500.

---

## Arguments and return values

For imported functions, arguments and return values cross the wire as JSON, so they must be
JSON-serializable. A `Date` arrives as a string; a `Map`, a `Set` or a `File`
does not survive at all. For file uploads, use an [API route](/reference/route-kinds)
with `multipart/form-data`.

An action returning `undefined` yields `undefined` at the call site.

---

## Errors

Throw an `HttpError` and the caller receives that status and message:

```ts
import { notFound, badRequest } from '@celsian/vura-core';

export async function getTodo(id: string) {
  if (!id) throw badRequest('id is required');
  const todo = await db.todos.find(id);
  if (!todo) throw notFound('No such todo');
  return todo;
}
```

```ts
try {
  await getTodo('');
} catch (err) {
  err.status;   // 400
  err.code;     // 'BAD_REQUEST'
  err.message;  // '[vura] todos#getTodo: id is required'
}
```

Any **other** thrown error is logged on the server and reaches the client as a
generic 500. That is deliberate: an unexpected error's message routinely
contains a connection string or a file path, and an action is called from a
browser. If you want the caller to see it, make it an `HttpError`.

---

## Security

Actions are a browser-to-server call, and the endpoint is guarded accordingly.

**Same-origin only.** A request must carry `Sec-Fetch-Site: same-origin`, or an
`Origin` matching the request host. A request with neither is rejected, because
a browser always sends one: a request without them is a script, and a script
should be calling an API route.

**Separate transports.** Imported functions require `content-type: application/json`.
Native submissions can reach only explicit form actions. A form action cannot
be called through the JSON transport, even with a valid JSON token.

**CSRF token.** For JSON calls, the client fetches a token from `GET /__vura/action`, which also
sets it as an `HttpOnly` cookie; every call sends the token in a header and the
server compares the two. Over HTTPS the cookie uses the `__Host-` prefix, so a
sibling subdomain cannot write it. Native forms use the same cookie protections
with the hidden token shown above. A form's `Origin`, when present, must match
the request's scheme, host and port, even with `Sec-Fetch-Site: same-origin`.

Arguments must be a JSON array, are size-capped, and an unknown id returns 404
without echoing what was asked for.

None of this authenticates the *caller*. Same-origin and CSRF checks prevent
cross-site calls; they do not establish an identity or permission to mutate data.
Every protected action must authenticate its caller and check ownership of the
requested resource using application-owned, server-verified credentials.

Guarding a page with [middleware](/reference/middleware) does **not** protect an
action. Middleware skips `/__vura/`, including the action token and call
endpoints, so an anonymous visitor can call an action directly even when the
page is inaccessible.

JSON actions receive only the arguments sent by the browser, not an injected Request
or session. Vura does not supply a `currentUser()` API. Never trust a user or
tenant id supplied as an argument. If authorization needs the request's session
cookie, use a form action with `readSession` or an authenticated API route.
Global API hooks run around the action endpoint, including native submissions.

---

## Where actions run

| Target | Server actions |
|---|---|
| `vura dev` | Yes |
| `vura build` + `node dist/server/entry.js` (Node) | Yes |
| Docker / VPS | Yes |
| Vura Platform (managed action Worker) | Yes |
| Cloudflare adapter | Not yet |
| Lambda adapter | Not yet |

The two adapters support API routes and server-rendered pages, but the action
endpoint is not implemented yet. The same is true of
[middleware](/reference/middleware).

---

## Calling an action from an event handler

The stub is an ordinary async function, so anything that awaits works:

```tsx
import { signal } from 'what-framework';
import { addTodo } from '../actions/todos.js';

const status = signal('');

export default function Form() {
  async function submit(e: Event) {
    e.preventDefault();
    status.set('saving');
    try {
      await addTodo(new FormData(e.target as HTMLFormElement).get('text') as string);
      status.set('saved');
    } catch (err: any) {
      status.set(err.status === 400 ? 'check your input' : 'something broke');
    }
  }

  return (
    <form onSubmit={submit}>
      <input name="text" />
      <button type="submit">Add</button>
      <span>{() => status()}</span>
    </form>
  );
}
```

The first action call in a session costs one extra request to fetch the CSRF
token; it is cached for the rest of the page's life.
