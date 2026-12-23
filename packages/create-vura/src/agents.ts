// AGENTS.md for generated projects.
//
// Written for coding agents and the people who read the same file. Every
// fenced example that starts with a `// src/...` path comment is written into a
// scaffolded project, type-checked and built by test/agents-md.test.ts, so an
// API rename fails there instead of teaching agents the old spelling.

import type { ScaffoldOptions } from './index.js';

const FENCE = '```';

/** CLAUDE.md for generated projects: Claude Code reads it, and `@AGENTS.md` imports the shared file. */
export const CLAUDE_MD = '@AGENTS.md\n';

/** The AGENTS.md written into a project scaffolded with `options`. */
export function agentsMd(projectName: string, options: ScaffoldOptions = {}): string {
  const optionalLayout = [
    options.hot ? '- `src/api/chat.ts`: hot WebSocket route (`compute.class: \'dedicated\'`, always on; deploying it to Vura needs hot approval for the project and an active paid plan).' : '',
    options.tasks ? '- `src/api/cleanup.ts`: scheduled task route (`kind: \'task\'`, cron `0 3 * * *`).' : '',
  ].filter(Boolean).join('\n');
  const taskCommands = options.tasks
    ? `| \`npx @celsian/vura-cli tasks list\` | The task routes and their schedules |
| \`npx @celsian/vura-cli tasks run cleanup --input '{}'\` | Run a task now, with its retries and timeout |
`
    : '';

  return `# Working on ${projectName}

A [Vura](https://vura.io) app: What Framework pages in \`src/pages/\`, file-based
API routes in \`src/api/\`, server actions in \`src/actions/\`. On the Vura
Platform, prerendered pages are static files, and server pages and API routes
run as serverless Workers, unless marked hot or moved to hot by the build (a
route needing a Node built-in that Workers lack). Self-hosted, \`node dist/server/entry.js\` serves it
all from one Node process. Reference: https://vura.io/reference/page-modes/.

## Commands

| Command | What it does |
|---------|--------------|
| \`npm run dev\` | \`vura dev\` on http://127.0.0.1:3000 (\`npm run dev -- --port 4000\` for another port) |
| \`npm run build\` | \`vura build\`: writes \`dist/\` (server, static pages, browser bundles, \`manifest.json\`) |
| \`npm run typecheck\` | \`tsc --noEmit\`: type errors, without building. Run it before \`npm run build\`. |
| \`node dist/server/entry.js\` | Serve the build. Listens on \`PORT\` (default 3000). |
| \`npx @celsian/vura-cli routes inspect --json\` | Every route's kind, compute class and memory, read from source without building |
| \`npx @celsian/vura-cli manifest\` | The API routes and pages a build would find, with their kinds and modes |
${taskCommands}
Every \`vura\` command takes \`--help\` for its flags, and exits 1 on a flag it does not take.

\`npx @celsian/vura-cli mcp\` serves the manifest, route placement, \`vura build\` and every command's help to an
MCP client over stdio. Register it as a stdio server with the command \`npx @celsian/vura-cli mcp\`.

## Layout

- \`vura.config.js\`: project config (\`defineConfig\` from \`@celsian/vura-core/config\`).
- \`src/pages/index.tsx\`, \`src/pages/about.tsx\`: static pages.
- \`src/pages/dashboard.tsx\`: client page that calls \`/api/hello\` with \`useFetch\`.
- \`src/styles.ts\`: the stylesheet every page passes in \`page.styles\`.
- \`src/api/hello.ts\`, \`src/api/health.ts\`: API routes on Function compute.
${optionalLayout ? optionalLayout + '\n' : ''}
File names are URLs: \`src/pages/blog/[slug].tsx\` serves \`/blog/:slug\`,
\`src/api/orders/[id].ts\` serves \`/api/orders/:id\` (\`req.params.id\`). A
\`_layout.tsx\` wraps every page below it. \`src/middleware.ts\` runs before
static files, API routes and pages.

## Page modes

Set \`export const page = { mode }\` on every page.

| Mode | Rendered | Browser JS | Use it for |
|------|----------|------------|------------|
| \`static\` | at build time | none | content that changes only on deploy |
| \`server\` | per request (\`revalidate: 60\` caches it, ISR) | none | data from a database, per-user pages |
| \`client\` | in the browser | the page | interactive or authenticated screens |
| \`hybrid\` | at build time, then hydrated | the page | prerendered pages with interactive parts |

## Loading data on the server

A page or layout exports \`loader\`; the component reads it with
\`useLoaderData\`. It runs per request for \`server\` pages and once at build
time for \`static\` and \`hybrid\` pages. A \`client\` page's own loader does not
run: it fetches from the browser instead (\`useFetch\` from
\`what-framework/data\`). The layouts of a \`client\` page still run their
loaders, once at build time as for \`static\` pages, and \`vura dev\` runs them
on each request.

${FENCE}tsx
// src/pages/posts/[id].tsx
import { useLoaderData, type LoaderContext } from '@celsian/vura-core';

export const page = { mode: 'server', title: 'Post' };

const POSTS: Record<string, { title: string }> = { '1': { title: 'Hello' } };

export async function loader(ctx: LoaderContext) {
  const post = POSTS[ctx.params.id];
  if (!post) throw ctx.notFound(); // renders the 404 page
  return { post };
}

export default function Post() {
  const { post } = useLoaderData<typeof loader>();
  return <article><h1>{post.title}</h1></article>;
}
${FENCE}

## API routes

${FENCE}ts
// src/api/items/[id].ts
import { notFound, type CelsianRequest, type CelsianReply } from '@celsian/vura-core';

export const route = { compute: { class: 'function', memory: '1gb' } };

const ITEMS: Record<string, { id: string; name: string }> = { '1': { id: '1', name: 'Ada' } };

export function GET(req: CelsianRequest, reply: CelsianReply) {
  const item = ITEMS[req.params.id];
  if (!item) throw notFound('No such item'); // a 404 with this message
  return reply.json(item);
}
${FENCE}

Export \`GET\`, \`POST\`, \`PUT\`, \`PATCH\`, \`DELETE\`, \`HEAD\` or \`OPTIONS\`.
\`compute.class: 'dedicated'\` makes a hot route (WebSockets, in-memory state);
deploying one to Vura needs hot approval for the project and an active paid plan.

## Server actions

Every named function exported from a file in \`src/actions/\` can be called from
a page by importing it. The browser bundle gets a stub that POSTs to the
server; the action file itself never reaches the browser. The build stops when
browser code uses anything else from that folder, so keep constants, schemas and
helpers that a page needs in \`src/lib/\`.

${FENCE}ts
// src/actions/todos.ts
import { badRequest } from '@celsian/vura-core';

export async function addTodo(text: string) {
  if (!text.trim()) throw badRequest('text is required'); // the caller sees a 400
  // Save it with your database here.
  return { text: text.trim() };
}
${FENCE}

${FENCE}tsx
// src/pages/todos.tsx
import { useSignal } from 'what-framework';
import { addTodo } from '../actions/todos.js';

export const page = { mode: 'hybrid', title: 'Todos' };

export default function Todos() {
  const last = useSignal('');
  return (
    <main>
      <button onClick={async () => last.set((await addTodo('milk')).text)}>Add milk</button>
      <p>{() => last()}</p>
    </main>
  );
}
${FENCE}

## Rules that are easy to get wrong

- **Each page, layout, API route, action file and \`src/middleware.ts\` is a
  separate bundle in production.** A module-level variable is not shared
  between them: keep shared state in a database, or on \`globalThis\` under a
  \`Symbol.for\` key. \`instanceof\` is false across bundles, so check an error's
  \`status\` instead.
- \`page\` and \`route\` exports must be literals: no variables, calls or
  spreads (\`styles: [baseStyles]\` is the exception). Vura reads them without
  running your code.
- Relative imports end in \`.js\`, even for \`.ts\` and \`.tsx\` files: the
  tsconfig uses Node16 resolution.
- Loader data and action arguments and results cross as JSON. A \`Date\`
  arrives in the browser as a string. \`ctx.request\` is \`undefined\` at build
  time (\`static\` and \`hybrid\` pages).
- Browser hooks (\`useFetch\`, \`useSWR\`, \`useQuery\`) render their loading
  state on the server. A page that imports \`useSWR\` or \`useQuery\` without a
  \`mode\` becomes a \`server\` page.
- Actions are protected against cross-site calls, not against anonymous
  callers. Middleware does not run for them. Check the caller inside the action,
  never trust an id passed as an argument, and throw an \`HttpError\`
  (\`notFound\`, \`badRequest\`, \`forbidden\`) for a status the caller should see;
  any other error reaches the browser as a plain 500.
- A \`hybrid\` page with a dynamic segment is prerendered only for its literal
  path. Use \`server\` for per-request pages.
`;
}
