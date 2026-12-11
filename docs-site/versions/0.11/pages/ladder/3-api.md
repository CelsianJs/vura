<!-- description: Add a backend endpoint to a Vura app: a file in src/api/ becomes a URL, and each exported HTTP method handles a request. -->
# Rung 3 — API route: a backend endpoint

You need a backend endpoint.

## Drop in a handler

Create any file in `src/api/`. The file path becomes the URL. Export named
functions for each HTTP method you want to handle:

```ts
// src/api/orders.ts
import type { CelsianRequest, CelsianReply } from '@celsian/vura-core';

export const route = { compute: { class: 'function', memory: '1gb' } };

export async function GET(req: CelsianRequest, reply: CelsianReply) {
  const orders = await db.orders.list({ userId: req.query.userId });
  return reply.json(orders);
}

export async function POST(req: CelsianRequest, reply: CelsianReply) {
  const order = await db.orders.create(req.parsedBody);
  return reply.status(201).json(order);
}
```

`req.parsedBody` is the parsed JSON body. `req.query` is the querystring as
a plain object: a key that appears once is a string, a repeated key
(`?tag=a&tag=b`) is an array of strings in order, on every target (Node,
standalone `vura dev`, Vite, `dist/functions/`, Cloudflare Workers, and AWS
Lambda). `req.params` has path params for dynamic routes, decoded
(`src/api/orders/[id].ts` -> `req.params.id`). A catch-all route gets the
rest of the path as one string: `src/api/files/[...path].ts` answers
`/api/files/a/b` with `req.params.path` set to `'a/b'`. A malformed escape
in a param, such as `%ZZ`, is answered with a 400 before the route and its
`onRequest` hooks run. Handlers that return a raw `new Response(...)` also
preserve headers and `Set-Cookie` values written via `reply.header()` or
`cookieSession` without overwriting the response's own `Content-Type` or
cookies, across every target.

## It runs on Function compute by default

Routes default to `compute: { class: 'function', memory: '1gb' }`, so that
line can be left out; it is there to show where compute is set. Function
routes are stateless and short-lived: the right target for REST APIs, form
handlers and webhook receivers. They run in-process in the Node production
build and compile to a standalone Worker entry for Cloudflare Workers.

`kind: 'serverless'` is the older name for a Function route and still works.

## Validation with Zod

Export a `schema` object from the route file and Vura validates the request
automatically before your handler runs. Validation failures return a
`400 VALIDATION_FAILED` response with structured details — you never see
invalid input inside the handler. The body is the same on every target (the
Node server, `vura dev`, the function entry, Lambda and Cloudflare): the first
failing part of the request (body, then query, then params) and its issues.

```ts
// src/api/orders.ts
import { z } from 'zod';
import { defineSchema } from '@celsian/vura-core';
import type { CelsianRequest, CelsianReply } from '@celsian/vura-core';

export const route = { compute: { class: 'function', memory: '1gb' } };

export const schema = defineSchema({
  body: z.object({
    item: z.string().min(1),
    qty: z.number().int().positive(),
  }),
  query: z.object({
    page: z.coerce.number().int().positive().default(1),
  }),
});

export async function POST(req: CelsianRequest, reply: CelsianReply) {
  // req.parsedBody is the validated+typed body ({ item: string; qty: number })
  // req.parsedQuery is the validated+coerced query ({ page: number }) —
  // z.coerce turned the raw "2" string into a real number.
  const { page } = req.parsedQuery as { page: number };
  // req.query holds the same validated values (req.query.page === 2).
  const order = await db.orders.create(req.parsedBody);
  return reply.status(201).json(order);
}
```

For `{ "item": "", "qty": -1 }` the route answers (the messages are Zod 4's):

```json
{
  "error": "Validation failed",
  "message": "Validation failed: • item: Too small: expected string to have >=1 characters • qty: Too small: expected number to be >0",
  "statusCode": 400,
  "code": "VALIDATION_FAILED",
  "issues": [
    { "message": "Too small: expected string to have >=1 characters", "path": ["item"] },
    { "message": "Too small: expected number to be >0", "path": ["qty"] }
  ]
}
```

`defineSchema` is a thin wrapper that infers the Zod output types so
`req.parsedBody` is the validated, typed body. Query params work the same
way: invalid requests get a 400, and the validated+coerced result is on
`req.parsedQuery` (numbers from `z.coerce` arrive as real numbers).
Once a query schema has run, `req.query` holds those same validated values:
reading the ergonomic property never hands back input that skipped the schema
you declared. `req.parsedQuery` is the explicitly-typed alias. Routes with no
query schema are unaffected, and `req.query` there is the raw strings from the
URL, as always. Vura does not ship Zod: install it once per project
(`npm install zod`). Zod 4 and Zod 3 both work, and so does any library whose
schemas have Zod's `parse` and `safeParse`.

## Calling an API route from a page

There is no generated RPC client. Call routes via `fetch` and share the
TypeScript types directly:

```ts
// src/lib/api.ts  (shared types and thin fetch wrappers)
export interface Order {
  id: string;
  item: string;
  qty: number;
}

export async function createOrder(body: { item: string; qty: number }): Promise<Order> {
  const res = await fetch('/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`POST /api/orders: ${res.status}`);
  return res.json() as Promise<Order>;
}
```

Import `createOrder` from both your pages and any server-side code that
needs it. The types flow without a code-generation step.

## Where routes run per adapter

| Target | Serverless route | Hot route |
|---|---|---|
| Node / VPS (default) | in-process | in-process |
| Cloudflare Workers | Worker entry | not supported — use VPS/Fly |
| AWS Lambda | Lambda handler | not supported |
| Fly.io | in-process | in-process |

Hot routes require a persistent process. When `vura build` detects a hot
route and the Cloudflare adapter is active, it emits a warning and excludes
the hot route from the Worker bundle.

## Next

**[Rung 4 — Hot route →](/ladder/4-hot/)**
