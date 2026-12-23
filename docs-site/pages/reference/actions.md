<!-- description: Server actions in Vura: a file under src/actions/ runs only on the server, and every function it exports is callable from client code. -->
# Server actions

A file under `src/actions/` runs on the server, always. Every function it
exports can be called from client code by importing it.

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

That is the whole feature. No endpoint to write, no fetch to hand-roll, no
route to keep in sync with a client call site. The import is type-checked
against the real function, so renaming an argument is a compile error at the
call site rather than a 400 at runtime.

---

## What the browser actually gets

Not the module. However a page imports a file in `src/actions/`, by a path, a
tsconfig alias or a package name, the bundler gets a generated stub in its
place:

```js
export function addTodo(...args) {
  return callAction('todos#addTodo', args);
}
```

The stub is written from the names of the file's exports alone, so a database
URL, an API key or a `node:fs` import inside an action file stays on the server.
This is the reason actions live in their own directory rather than being marked
with a directive inside a page file: the boundary is a location, which is easy
to see.

The server bundle imports the real module, and that import is what registers
the action. It imports every action file, also one that no page uses.

---

## What browser code can import

From `src/actions/` the browser code of a page gets the server actions of its
own app and nothing else. An action is a function exported by name, as
`export async function addTodo`, `export const addTodo = ...` or
`export { addTodo }`, from a `.ts`, `.tsx`, `.js` or `.mjs` file. The file can be
in a subfolder, unless that is a link or its name starts with `_`. A small helper
that an action file exports, such as `formatPrice`, is an action too: a page calls
it on the server and gets a promise.

An index file can pass actions on, with `export * from './todos.js'`,
`export { addTodo } from './todos.js'` or `export * as todos from './todos.js'`.

`vura build` stops when browser code uses anything else, and names the page and
the file:

- a constant, an object, a class, an enum or a default export of an action file
- a function that is written in another way: a generator, one that comes from
  `export const { addTodo } = ...`, one that a `let` gets later, or one with a
  letter outside ASCII in its name
- a helper in a folder such as `src/actions/_shared/`, or a file in a linked folder
- an action of another Vura app in the same repository, which has no endpoint in this one
- a copy or a hard link of an action file, which some package managers make to install a `file:` dependency

Move what the browser needs to a file outside `src/actions/`, for example to
`src/lib/`, and import it from there on both sides. Types do not count, and
neither does what only the server runs: a `static` or `server` page, or a
`loader`. An `import()`, a `require()` and a namespace that is passed around use
every export of a file, so import actions by name from a file that also exports
something else.

The build reads an action file without running it. A value that could be a
function for all it can tell, such as `export const schema = z.object({})`, gets
a stub that no endpoint answers. Keep such values outside as well.

It knows another Vura app by its `package.json`, which has to name a Vura package
in `dependencies` or `devDependencies`. If it does not, for example because the
root of the repository has all dependencies, a page that imports an action of
that app gets its source.

The folder is `src/actions/`, in lower case. A single file `src/actions.ts` is
an ordinary module, and so is anything in `src/Actions/` on Linux: a page that
imports it gets its source.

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

A page can import only **named** function exports.

---

## Arguments and return values

Arguments and return values cross the wire as JSON, so they must be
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

**JSON only.** The endpoint requires `content-type: application/json`, which an
HTML form cannot send cross-site without a preflight.

**CSRF token.** The client fetches a token from `GET /__vura/action`, which also
sets it as an `HttpOnly` cookie; every call sends the token in a header and the
server compares the two. Over HTTPS the cookie uses the `__Host-` prefix, so a
sibling subdomain cannot write it.

Arguments must be a JSON array, are size-capped, and an unknown id returns 404
without echoing what was asked for.

**Every function is an endpoint.** The server answers for every function that an
action file exports, whether or not a page imports it. `vura dev` prints the list
of actions, and `dist/manifest.json` has it under `actions`. A default export and
a function that the file passes on from another one answer as well, although the
list does not name them. Keep what only the server calls outside `src/actions/`.

None of this authenticates the *caller*. Same-origin and CSRF checks prevent
cross-site calls; they do not establish an identity or permission to mutate data.
Every protected action must authenticate its caller and check ownership of the
requested resource using application-owned, server-verified credentials.

Guarding a page with [middleware](/reference/middleware) does **not** protect an
action. Middleware skips `/__vura/`, including the action token and call
endpoints, so an anonymous visitor can call an action directly even when the
page is inaccessible.

Actions receive only the arguments sent by the browser, not an injected Request
or session. Vura does not supply a `currentUser()` API. Never trust a user or
tenant id supplied as an argument. If authorization needs the request's session
cookie or Celsian authentication hooks, use an authenticated API route, where
the request is available, rather than assuming a page guard covers the action.

---

## Where actions run

| Target | Server actions |
|---|---|
| `vura dev` | Yes |
| `vura build` + `node dist/server/entry.js` (Node) | Yes |
| Docker / VPS | Yes |
| Cloudflare adapter | Not yet |
| Lambda adapter | Not yet |

The two adapters support API routes and server-rendered pages, but the action
endpoint is not implemented yet. The same is true of
[middleware](/reference/middleware). A build for one of them stops at a project
that has either, and names the files of the actions. If only the server calls
these functions, move the files out of `src/actions/`.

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
