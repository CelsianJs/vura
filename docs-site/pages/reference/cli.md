<!-- description: Reference for the vura CLI and create-vura: dev, build, deploy and the other commands, with their flags. -->
# CLI reference

Vura ships two executables: `vura` (the project CLI) and `create-vura` (the scaffolder).

`vura <command> --help` (or `-h`) prints that command's usage and flags and exits without running it. `vura --help` lists every command, and `vura --version` (or `-v`) prints the installed CLI version. A flag the command does not take, or `--flag=value` instead of `--flag value`, exits 1 and names it before anything runs.

Every command that takes `--json` keeps stdout parseable when it fails, too. It exits 1, prints the error on stderr as usual, and prints this on stdout:

```json
{
  "error": {
    "message": "Not authenticated. Run `vura login`, set VURA_TOKEN, or pass --token <token>."
  }
}
```

That covers an unknown flag or subcommand, a missing token, an API error and any error the command throws.

---

## `vura dev`

Start the local development server.

```sh
vura dev [--port <n>] [--host <addr>]
```

| Flag | Default | Effect |
|---|---|---|
| `--port <n>` | `3000` | Port to listen on. |
| `--host <addr>` | `127.0.0.1` | Host to bind. Use `0.0.0.0` to expose on the local network. |

**Expected output:**

```
  vura dev

  Found 2 API routes, 3 pages
  Vite not found, starting standalone dev server...

  Server listening on http://127.0.0.1:3000

  API Routes:
    λ GET                /api/health
    λ GET                /api/hello
  Pages:
    ◆ static             /about
    ◇ client             /dashboard
    ◆ static             /
```

That is the default scaffold. With `vite` installed in the project, `vura dev` runs through the Vite plugin instead of the standalone server.

File changes in the configured API and page directories are picked up without restart. Type changes to route config (e.g. changing `kind`) require a page reload.

On macOS, the standalone server also checks source metadata for saves missed
by native file notifications. It only reloads when content changes and the new
generation builds successfully. If you use Vite and a save is missed on a
mounted or busy filesystem, try `CHOKIDAR_USEPOLLING=1 vura dev`.
Polling can use more CPU; prefer native events where reliable.

Without Vite, a save rebuilds only the bundles that import the changed file, and open pages reload once all of them build. Other modules keep their instance, and their module-level state, until a file they import changes. Adding, removing or reconfiguring a route rebuilds everything. While a save fails to build, the dev server keeps serving the last version that built and prints the error. When a page or loader throws at request time, both standalone `vura dev` and the Vite plugin render an escaped HTML error overlay showing the error name, message, source location, and stack trace (production responses remain masked).

Request URLs are parsed with the same `parseIncomingUrl` guard used in production, rejecting malformed `Host` headers and protocol-relative targets (`//evil.com`) with `400 Bad Request`. Repeated query parameters (`?tag=a&tag=b`) are passed as arrays to pages, API routes, and middleware, matching production. Set `VURA_CORS_ORIGIN` (legacy `THEN_CORS_ORIGIN` is still accepted) to enable automatic CORS headers and preflight responses during standalone development.

Hot routes that export a `websocket()` handler accept WebSocket upgrades in dev (requires the `ws` package; `create-vura --hot` adds it). Edits to a hot route file apply on the next connection, and per-route `origins` allowlists are enforced just like in production.

---

## `vura build`

Build the project for production.

```sh
vura build
```

Reads the first project config it finds in the current directory: `vura.config.js`, `vura.config.mjs`, then `vura.config.ts`. TypeScript config works on all supported Node lines. See the [config reference](/reference/config/).

For a server-page-only deployment to Vura Workers, `vura build --worker-pages-only`
skips generating the Node server and its duplicate page bundles. It checks
every page against the generated Worker route table. An app with a custom
adapter, middleware, hooks, layouts, API routes, actions, disabled Workers
or a page outside that Worker needs the normal build. If a page cannot
be bundled, the command fails without replacing the previous `dist/`.
Run `vura build` without the flag for Node hosting or a mixed deployment.

**Expected output:**

```
  vura build

  Root: /home/user/my-app
  Scanning routes...
  Found 3 API routes
  Found 4 pages
  Using What Framework JSX runtime
  Bundling 1 browser page entry...
    ◇ /dashboard → dist/static/_then/pages/dashboard.3a69b88315a5.js
  Rendering 3 build-time pages...
    ◆ /about → dist/static/about/index.html
    ◆ /dashboard → dist/static/dashboard/index.html
    ◆ / → dist/static/index.html
  Building...
  Precompressed static assets (8 brotli and gzip files)
  API routes: 2 serverless, 0 hot, 1 task
  Server entry: /home/user/my-app/dist/server/entry.js
  Functions: 2 serverless bundles
  Tasks: 1 task entry

  Build complete in 181ms

  Routes:
    ⏳ POST               /api/cleanup                   task
    λ GET                /api/health                    serverless
    λ GET                /api/hello                     serverless
    ◆ PAGE               /about                         static
    ◈ PAGE               /blog/:slug                    server
    ◇ PAGE               /dashboard                     client
    ◆ PAGE               /                              static
```

That is the default scaffold plus a task route and a `server` page. Function routes are counted as `serverless`, the manifest's name for them. The counts come from the built manifest, so a route the build moves to dedicated compute counts as `hot`. The client page `/dashboard` is also rendered at build time: its HTML shell is static and its bundle hydrates it.

`dist/Dockerfile` and `dist/fly.toml` are emitted only when hot routes are present in the project.

Warm rebuilds reuse content-addressed stage artifacts and precompressed `.br`/`.gz` variants from `.vura/cache/build` (using `COPYFILE_FICLONE` reflinks when available) while still rendering build-time pages fresh. Set `VURA_NO_CACHE=1` to force a clean, uncached build. See [Build output](/reference/build-output/) for cache details.

---

## `vura tasks list`

List all task routes in the project.

```sh
vura tasks list [--json]
```

**Expected output:**

```
  Task routes:

    cleanup  (cron: 0 3 * * *)
    notify
```

`--json` prints only JSON, so it can be piped:

```json
{
  "tasks": [
    { "name": "cleanup", "urlPattern": "/api/cleanup", "filePath": "src/api/cleanup.ts", "schedule": "0 3 * * *" },
    { "name": "notify", "urlPattern": "/api/notify", "filePath": "src/api/notify.ts", "schedule": null }
  ]
}
```

Runs against the source files; does not require a running server.

---

## `vura tasks run`

Trigger a task by name immediately, with the same retry and timeout semantics as the production server.

```sh
vura tasks run <name> [--input <json>]
```

| Argument / Flag | Description |
|---|---|
| `<name>` | Task name derived from the file path: `/api/report` → `report`, `/api/jobs/notify` → `jobs.notify` |
| `--input <json>` | Optional JSON string passed as `ctx.input` to the handler. |

**Expected output (success):**

```json
{
  "ok": true,
  "taskName": "cleanup",
  "attempts": [
    {
      "index": 1,
      "startedAt": "2026-12-06T23:02:30.088Z",
      "durationMs": 0
    }
  ],
  "result": {
    "deletedCount": 0
  },
  "status": "completed"
}
```

**Expected output (unknown task):**

```
  Unknown task: "typo"
  Available tasks: cleanup
```

Exits with code `1` on failure (unknown task, handler throws, exhausted retries).

---

## `vura admin`

Launch a local web dashboard for the current project — routes, deployment targets, build output, and environment variables — inspired by Vercel's dashboard.

```sh
vura admin [--port <n>] [--host <addr>]
```

| Flag | Default | Effect |
|---|---|---|
| `--port <n>` | `4000` | Port to listen on. |
| `--host <addr>` | `127.0.0.1` | Host to bind. **Must be a loopback address** (`127.0.0.1`, `localhost`, or `::1`). |

The dashboard scans your project with `buildManifest`, shows API routes and pages, reports which build artifacts exist under `dist/`, and lets you **edit `.env` and `.env.local`** in the browser.

**Loopback only, by design.** Because the dashboard reads and writes local secrets, `vura admin` refuses to bind to a non-loopback host and exits with an error. Its API validates the per-session token in constant time via `X-Vura-Admin-Token` (legacy `X-Then-Admin-Token` is still accepted), enforces same-origin checks, and rejects malformed `Host` headers and protocol-relative targets with `400 Bad Request`.

**Expected output:**

```
  ┌─────────────────────────────────────────┐
  │                                         │
  │   vura admin                            │
  │                                         │
  │   Dashboard:  http://localhost:4000     │
  │   Token:      WiaMVIcJ...               │
  │   Project:    my-app                    │
  │                                         │
  │   3 API routes · 4 pages                │
  │                                         │
  └─────────────────────────────────────────┘
```

The server runs until interrupted (`Ctrl-C`).

---

## `vura manifest`

Print the API routes and pages a build would find, with each route's kind and methods and each page's mode.

```sh
vura manifest [--json]
```

| Flag | Effect |
|---|---|
| `--json` | Print the whole route manifest as JSON instead of the table, and nothing else, so it can be piped. |

Reads the source files, like `vura routes inspect`; nothing is built.

**Expected output:**

```
  Scanning routes...

  API Routes:
    task         POST                 /api/cleanup
    serverless   GET                  /api/health
    serverless   GET                  /api/hello

  Pages:
    static       /about
    server       /blog/:slug
    client       /dashboard
    static       /

  Total: 3 API routes, 4 pages
  Timestamp: 2026-12-06T23:02:38.965Z
```

---

## `vura routes inspect`

Inspect source routes as user-facing runtime profiles without deploying or
mutating infrastructure.

```sh
vura routes inspect [--json]
```

Profiles map current route/page declarations into Vura Platform vocabulary:
`static`, `cold`, `hot`, `task-cold`, and `cron-cold`. Planned profiles such as
`task-hot` remain advice only until platform proof exists.

Use `--json` for agent-readable output with:

- route/task pattern,
- source intent (`kind:*` or `mode:*`),
- effective profile,
- backing target,
- schedule/websocket metadata,
- warnings,
- exact next command where one exists.

---

## `vura runtime advise`

Explain deterministic runtime-placement recommendations from the local manifest.
This command is read-only and never promotes, demotes, deploys, or creates
provider resources.

```sh
vura runtime advise [--json]
```

The first advisor pass is manifest-only:

- WebSocket routes confirm or recommend `hot`.
- Server/hybrid pages confirm `hot` server entry placement.
- Task routes confirm `task-cold`.
- Scheduled task routes confirm `cron-cold` dispatch.
- Long task timeouts warn about planned `task-hot` placement.

---

## `vura mcp`

Serves the project to a coding agent over the [Model Context Protocol](https://modelcontextprotocol.io), on stdin and stdout. Start it from the project root, or register it with your agent as a stdio server whose command is `npx @celsian/vura-cli mcp`:

```json
{
  "mcpServers": {
    "vura": { "command": "npx", "args": ["@celsian/vura-cli", "mcp"] }
  }
}
```

That is the `.mcp.json` format Claude Code and Cursor read. With the Claude Code CLI: `claude mcp add vura -- npx @celsian/vura-cli mcp`.

| Tool | Runs | Returns |
|---|---|---|
| `vura_manifest` | `vura manifest --json` | Pages with their modes, API routes with methods and compute class, layouts, middleware, tasks |
| `vura_routes_inspect` | `vura routes inspect --json` | Where each route runs and why |
| `vura_runtime_advise` | `vura runtime advise --json` | Placement recommendations |
| `vura_tasks_list` | `vura tasks list --json` | Task routes with their files and cron schedules |
| `vura_build` | `vura build` | The build output, marked as an error when the build fails |
| `vura_help` | `vura <command> --help` | Usage and flags for one command (`command` argument), or all commands |

`vura_build` writes `dist/`. Every other tool only reads, and each says so in its MCP annotations. The JSON tools return the command's JSON both as text and as structured content. Each tool runs the CLI in a child process, so nothing a command logs reaches the protocol stream. The server stops when its input closes.

---

## `vura login`

Authenticate the CLI against the Vura Platform (see `vura deploy` below). Credentials are written to `~/.vura/credentials` at mode `0600`, the same file every other platform-aware command reads.

```sh
vura login
vura login --token <token>
```

| Flag | Effect |
|---|---|
| `--token <t>` | Store this token directly ("paste-token" mode) instead of prompting for email/password. The token is verified against the API before it's saved. |
| `--api-url <url>` | API base URL (else `VURA_API_URL`, else `https://api.vura.io`). |

With no flags, `vura login` prompts interactively for an email and password (masked) and exchanges them for a token. Interactive mode requires a real terminal — in CI or other non-interactive environments, use `--token` with a token obtained separately.

---

## `vura teams` / `vura projects`

Thin wrappers over the Vura Platform's team and project APIs. Every subcommand resolves the auth token the same way `vura deploy` does (`--token` > `VURA_TOKEN` > `~/.vura/credentials`), says on stderr which of those it used and which API it calls (`Using the token from VURA_TOKEN with https://api.vura.io`), and prints `run vura login` on a `401`.

```sh
vura teams list [--json]
vura teams create <name> [--slug <slug>]

vura projects list [--team <id-or-slug>] [--json]
vura projects create <name> [--team <id-or-slug>]
```

| Flag | Effect |
|---|---|
| `--slug <slug>` | `teams create` only: URL slug for the new team. |
| `--team <id-or-slug>` | `projects` only: the team to work in. |
| `--json` | `list` only: print only JSON on stdout, `{ "teams": [...] }` or `{ "team": {...}, "projects": [...] }`. The token line stays on stderr. |
| `--token <token>` | API token (else `VURA_TOKEN`, else the one `vura login` saved). |
| `--api-url <url>` | API base URL (else `VURA_API_URL`, else `https://api.vura.io`). |

- `--team` accepts either a team id or a team slug. If omitted, the CLI uses your only team — every account gets one automatically at signup. With multiple teams, `--team` is required and the error lists your team slugs to choose from.
- `vura projects create` derives a slug from `<name>` automatically (mirroring how the API itself derives slugs) — an explicit slug flag isn't needed.
- If the current directory looks like a Vura project (a `vura.config.*` is present) and isn't already linked, `vura projects create` writes `.vura/project.json` for you, so `vura deploy` picks up the new project immediately. It never overwrites an existing link.

---

## `vura deploy`

```sh
vura deploy [--prod] [--token <token>] [--api-url <url>] [--project-id <id>]
```

| Flag | Effect |
|---|---|
| `--prod` (or `--production`) | Deploy to production instead of a preview. |
| `--token <token>` | API token (else `VURA_TOKEN`, else the one `vura login` saved). |
| `--api-url <url>` | API base URL (else `VURA_API_URL`, else `https://api.vura.io`). |
| `--project-id <id>` | Project id (else `VURA_PROJECT_ID`, else `.vura/project.json`). |

Deploys the `dist/` build output to the Vura Platform. The command ships in the open-source CLI and runs through these checks —

1. Resolve an auth token (`--token` > `VURA_TOKEN` > `~/.vura/credentials`, i.e. whatever `vura login` wrote). Missing → `Not authenticated. Run vura login, set VURA_TOKEN, or pass --token <token>.` Before anything is uploaded, stderr names the token's source and the API URL.
2. Resolve a linked project (`--project-id` > `VURA_PROJECT_ID` > `.vura/project.json`, i.e. whatever `vura projects create` wrote). Missing → points you at `vura teams list` and `vura projects create`.
3. Require a build at `dist/manifest.json` → run `vura build` first if missing.
4. Upload via `@celsian/vura-adapter-vura`'s `deployToVura`. That adapter package is published to npm as an optional peer dependency of the CLI, so it isn't pulled in automatically — if it's missing, this step fails with:

   ```
     Managed Vura deploy support is not installed in this CLI package.
     Install it with: npm install @celsian/vura-adapter-vura
   ```

   The upload is `dist/` alone when the platform can serve the whole build from Worker functions and static files. When it runs part of the build on the hot server, the upload also carries `package.json` and `node_modules` from the current directory, so install your dependencies first. These run on the hot server:

   - an API route or task with `compute: { class: 'dedicated' }`, a WebSocket route, and a task with a legacy hot marker such as `hot: true`
   - a server page the build could not write as a Worker function: it asks for compute other than `function`, it needs a module or code generation a Worker cannot run, or the middleware cannot run in a Worker
   - server actions the build could not write as a Worker function, for the same module and code generation reasons
   - API routes behind middleware that cannot run in a Worker

   A build without Worker functions (`build: { workerFunctions: false }`, or built with Vura 0.11) runs every server page there, and its server actions too when anything else runs there. When `node_modules` is missing, the error names each page and route that needs it and the directory it checked. To deploy without installing them, build on the platform with `vura-platform deploy --git`.

Exits with code `1` when any step fails. This is not a gate on capability — `vura build` produces deployable artifacts for all self-host targets today regardless of platform access. See the [self-host guides](/self-host/).

---

## `create-vura`

Scaffold a new Vura project.

```sh
npm create vura@latest [project-name] [--hot] [--tasks] [--no-install]
# or
npx create-vura [project-name] [--hot] [--tasks] [--no-install] [--dry-run]
```

| Flag | Effect |
|---|---|
| `--hot` | Add `src/api/chat.ts`, a hot WebSocket route on dedicated compute, and the `ws` dependency. Deploying it to Vura needs hot approval for the project and an active paid plan. |
| `--tasks` | Add `src/api/cleanup.ts`, a scheduled task route. |
| `--no-install` | Write files but skip dependency installation. Useful for CI or offline environments. |
| `--dry-run` | Print what would be written without touching the filesystem. |
| `--version` / `-v` | Print the installed `create-vura` version and exit. |
| `--help` / `-h` | Print usage. |

Unknown flags exit `1` and name the unsupported flag instead of being silently ignored. When `project-name` is omitted, the scaffolder prompts interactively.

**Expected output:**

```
  create-vura

  Creating project in /home/user/my-app...

  + package.json
  + vura.config.js
  + README.md
  + src/api/hello.ts
  + src/api/health.ts
  + src/pages/index.tsx
  ...

  Installing dependencies...
  ✓ done

  Next:
    cd my-app
    npm run dev
```

The default scaffold has static pages, a client page, and serverless `/api/hello` and `/api/health` routes, so it deploys on Vura's free tier. It also writes `AGENTS.md`, which tells coding agents the project's commands, layout, page modes, loaders, actions and the rules that are easy to get wrong, and a `CLAUDE.md` that imports it. The self-host CI jobs scaffold with `--hot --tasks` and smoke-test every route kind.
