<!-- description: Run work at API request completion with Vura's after and waitUntil helpers on Node and Workers. -->
# Request completion

Use `after(req, callback)` to start work once the API handler and its [response hooks](/reference/hooks) have finished. Use `waitUntil(req, promise)` to track work that has **already started**. Both take the request you received; there is no global current request.

```ts
// src/api/stories/[slug].ts
import { after, waitUntil, type VuraRequest } from '@celsian/vura-core';
import { getStory, recordRead, refreshIndex } from '../../stories.js';

export async function GET(req: VuraRequest) {
  const story = await getStory(req.params.slug);
  if (!story) return new Response('Not found', { status: 404 });

  const id = story.id;
  after(req, () => recordRead(id));  // starts at request completion
  waitUntil(req, refreshIndex(id));  // starts now
  return { id, title: story.title };
}
```

Both calls return `void`. Return the promise from an `after` callback so Vura can track it. Callbacks start in registration order and can overlap. If one job depends on another, await them in a single callback.

## When work runs

Register work in an API handler or its `onRequest`, `onError` or `onResponse` hooks. Registered callbacks also run on errors and early responses. Completion means the response decision, **not** that the client has received the last byte of a stream. Don't use these callbacks to change a response or read a consumed request body.

- **Node:** the API lifecycle runs the jobs after the response hooks. A normal response can return while jobs are pending. Error handling can wait for them.
- **Workers:** when the host supplies an execution context, Vura passes a single promise for the request's work to `ctx.waitUntil`.
- **No host extension:** generated handlers and `executeWithHooks` await the work before returning. If the host throws while registering work, Vura logs the failure and awaits the jobs.

An exception or rejected promise is logged without replacing the response or skipping other jobs. `waitUntil` observes rejections immediately, even while the handler is running. Registration on a different, copied or completed request throws. Pages, middleware and server actions do not supply an API request for this purpose.

This is for short, noncritical work such as metrics. A process restart or a host execution limit can interrupt it. Use [tasks](/reference/tasks) when work needs retries or must survive the request.
