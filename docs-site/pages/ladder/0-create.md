<!-- description: Create a Vura app with npm create vura@latest, start the dev server, and see the files the scaffold gives you. Needs Node 20 to 26. -->
# Rung 0 — Create: your first running app

You need a working app.

## Prerequisites

Node 20, 22, 24 or 26. Any package manager (npm, pnpm, or yarn).

## Create the project

```sh
npm create vura@latest my-app
cd my-app
npm run dev
# → Server listening on http://127.0.0.1:3000
```

For a standalone project on pnpm 11 or later, the starter declines esbuild's
install script and uses its platform binary. Inside a pnpm workspace the
parent workspace controls build permissions. Keep optional dependencies enabled.

```sh
pnpm create vura@latest my-app
# or
yarn create vura my-app
```

## What you got

Running `create-vura` emits thirteen files:

```
my-app/
├── package.json
├── vura.config.js
├── tsconfig.json
├── .gitignore
├── README.md
├── AGENTS.md              ← commands, layout and rules for coding agents
├── CLAUDE.md              ← one line, @AGENTS.md, for Claude Code
└── src/
    ├── styles.ts          ← shared style strings the pages import
    ├── pages/
    │   ├── index.tsx      ← static home page
    │   ├── about.tsx      ← static about page
    │   └── dashboard.tsx  ← client-interactive page (signals)
    └── api/
        ├── hello.ts       ← Function route, GET /api/hello
        └── health.ts      ← Function route, GET /api/health (uptime)
```

The home page, as emitted by `create-vura`:

```tsx
// src/pages/index.tsx
import { baseStyles } from '../styles.js';

export const page = { mode: 'static', title: 'Home — my-app', styles: [baseStyles] };

export default function HomePage() {
  return (
    <div class="home">
      <h1>Welcome to Vura</h1>
      <p>Built with What Framework + Vura API routes</p>
      <nav>
        <a href="/about">About</a>
        {' | '}
        <a href="/dashboard">Dashboard</a>
      </nav>
    </div>
  );
}
```

The hello API, as emitted:

```ts
// src/api/hello.ts
import type { CelsianRequest, CelsianReply } from '@celsian/vura-core';

// Function is the safe default: scale-to-zero compute with 1 GiB of memory.
export const route = { compute: { class: 'function', memory: '1gb' } };

export function GET(req: CelsianRequest, reply: CelsianReply) {
  return reply.json({ message: 'Hello from Vura!' });
}
```

Static pages, a client page, and Function routes, all in the same project with no glue. Everything in the default scaffold deploys on Vura's free tier: pages are static files and API routes are Functions that scale to zero.

## Opt-in examples

Two route kinds are left out of the default because they run on machines of their own. Add them when you need them:

| Flag | Adds | Deploys as |
|---|---|---|
| `--hot` | `src/api/chat.ts`, a WebSocket route, plus the `ws` package | a dedicated, always-on server; deploying it to Vura needs hot approval and a paid plan |
| `--tasks` | `src/api/cleanup.ts`, a nightly cron task | a task route ([rung 5](/ladder/5-tasks/)) |

```sh
npm create vura@latest my-app -- --hot --tasks
```

Keep the first `--`: it tells npm to pass the remaining flags to the starter.

Any route becomes hot by declaring `export const route = { compute: { class: 'dedicated' } };`. [Rung 4](/ladder/4-hot/) covers when that is worth it.

## A note on page modes

Two modes appear in the scaffold:

| mode | what ships |
|---|---|
| `static` | pre-rendered HTML at build time, zero JS |
| `client` | fully interactive; What Framework signals |

The dashboard page uses `mode: 'client'` with a `useSignal` counter — that is the only page that ships JavaScript.

For per-request rendering, add a `server` page; caching is introduced in rung 2.

## Next

**[Rung 1 — Static page →](/ladder/1-static/)**
