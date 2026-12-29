<!-- description: Deploy a Next.js, Vura, Celsian or What app, or a monorepo of them, to the Vura Platform from a coding agent or a script, with no dashboard steps. -->
# Deploy with an agent

**What you'll have at the end:** an app (or every app in a monorepo) online at a `vura.app` URL, deployed by a coding agent or a script with no dashboard steps, and checked to be serving.

This page is written for coding agents as much as for people. Every command takes `--json`, prints one JSON result on stdout, and sends progress to stderr. The short version is on [Deploy quick reference](/platform/deploy-quick-reference).

> **Status on 2026-12-28.** Every team can deploy static files and serverless code (API routes, a Celsian app, a default Next.js app, Vura `mode: 'server'` pages). Hot servers are not open yet: a production deploy that needs one is refused. Builds from Git (`deploy --git`) wait for the build machine, so build locally and upload. The [quick reference](/platform/deploy-quick-reference) table says what changes when the build machine lands.

## The one command

```sh
npx vura-platform@latest deploy --cwd <app-folder> --team <team-slug> --prod --json
```

With `vura-platform` 0.6.0 or later (`npx vura-platform@latest` gets it) and no project linked to the folder, this:

1. links the team's project named after the folder (the `package.json` name without its scope, else the folder name; `--name` overrides it), or creates it,
2. saves the link in `<app-folder>/.vura/project.json`,
3. uploads the build output and waits until the deployment is ready and promoted,
4. waits until the URL answers with the new deployment, then prints `"live": true`.

It never links a project that already has deployments unless `--name` names it, so a common folder name like `web` cannot replace another app's production; it fails with `PROJECT_EXISTS` instead. Keep `.vura/project.json` (commit it, it holds only the project id) so later deploys need no `--team`.

The result:

```json
{
  "id": "96cd2e78-0895-4071-9657-b4993f1ec952",
  "url": "https://dk-what-two-fae244da.vura.app",
  "status": "ready",
  "live": true,
  "projectId": "0b5369c1-953f-4f20-a08f-02a93c078dd6",
  "production": true,
  "promoted": true,
  "projectCreated": true,
  "projectName": "dk-what-two"
}
```

`vura-platform deploy` uploads what is already built, so run the app's build first. Two exceptions: a Celsian app is bundled by `deploy`, and a default Next.js app is built by `deploy` through OpenNext.

## Sign in without a browser

The CLI reads its token from `--token`, then `VURA_TOKEN`, then `~/.vura/credentials`.

| Situation | What to do |
|---|---|
| A person has run `vura-platform login` (or `vura login`) on this machine | Nothing. The token in `~/.vura/credentials` is used. `vura-platform whoami --json` shows the account and its teams. |
| CI or a fresh machine | Set `VURA_TOKEN`. A person creates the first token at [app.vura.io/settings#tokens](https://app.vura.io/settings#tokens). Once signed in, `vura-platform tokens create <name> --scopes deploy:write,project:write --output token.json` makes more. |
| No token at all | Stop and ask a person. A token cannot be created without signing in. |

Never print a token, paste it into a file in the repository, or pass it where logs keep it. `--token` is fine in a terminal, `VURA_TOKEN` is better in CI.

Pick the team with `vura-platform teams --json` and pass its `slug` as `--team` (or set `VURA_TEAM`). A project belongs to one team, and the team decides what it may run.

## By framework

"Today" is 2026-12-11 with `vura-platform` 0.6.1, the npm `latest`.

| Framework | Build | Uploads | Runs as | Works today |
|---|---|---|---|---|
| Static site, React, Vite | `npm run build` | `dist/` (or `build/` for Create React App) | Static files, SPA fallback | Yes |
| What, SPA | `npm run build` (`vite build`) | `dist/` | Static files, SPA fallback | Yes |
| What, server-rendered | `vite build` plus its server | - | Not supported yet | No |
| Vura, static, client and hybrid pages, API routes | `npm run build` (`vura build`) | `dist/` with `manifest.json` | Pages on static files, API routes serverless | Yes |
| Vura, `mode: 'server'` pages | `npm run build` | `dist/` | Serverless from Vura 0.12.0. Vura 0.11 and older: hot (refused without approval) | Yes, on Vura 0.12.0 or later |
| Vura, `kind: 'hot'` routes, WebSockets | `npm run build` | `dist/`, `package.json`, `node_modules/` | Hot server | Only with hot approval and a paid plan |
| Celsian | none needed | The CLI bundles `src/app.ts` (or `src/index.ts`) into one Function | One serverless Function for every route | Yes |
| Celsian with WebSockets or SSE hubs | - | - | Uploaded as a Function with a warning; the socket routes do not work | Partly |
| Next.js, `output: "export"` | `next build` | `out/` | Static files | Yes |
| Next.js, default (server rendering, route handlers, middleware, ISR) | none: `deploy` runs `next build` through OpenNext | The OpenNext Worker and `.open-next/assets` | One serverless Function, static assets on R2 | Yes |
| Next.js, `output: "standalone"` | - | - | Refused: `NEXT_STANDALONE`. Remove it to deploy serverless | No |

**Next.js through OpenNext** needs `vura-platform` 0.6.0 or later. `deploy` builds a default Next.js app itself with a pinned `@opennextjs/cloudflare`, so do not run `next build` first and do not add OpenNext to the app. It needs Next.js 16.5.2 or a later 16.5. Next.js 15 is refused with `NEXT_VERSION_UNSUPPORTED`: upgrade with Next.js's own tool, `npx @next/codemod@canary upgrade 16.5 --skip-adoption`, then deploy again. `npx vura-platform@latest doctor --next` checks this without a build. `next/image` serves the original image without resizing for now. ISR and `revalidate` work through a per-deployment cache.

Next.js Cache Components (`cacheComponents: true`, on in a new create-next-app) need `vura-platform` 0.6.5 or later. With an older CLI, `'use cache'` pages keep serving their build-time copy: deploy again with `npx vura-platform@latest`.

**Vura apps with a `src/middleware.ts`** need Vura 0.13.2 or later. `deploy` refuses an older build and prints the command to update.

**Vura server pages** run serverless from Vura 0.12.0 on (`npm create vura@latest` scaffolds the current release). An app on Vura 0.11 or older is refused with `HOT_APPROVAL_REQUIRED`: upgrade with `npm install @celsian/vura-core@0.12 @celsian/vura-cli@0.12 @celsian/vura-adapter-vura@0.12`, rebuild, redeploy.

A Vura app can also deploy with the framework's own CLI, `npx @celsian/vura-cli deploy [--prod]`. It uses the same token and `.vura/project.json`, but has no `--team` and no `--json`, so agents should use `vura-platform`.

### Framework notes

- **Vura:** `vura build` writes `dist/manifest.json`, which tells the platform where each route runs. `vura-platform runtime-map <deployment-id>` shows it after a deploy.
- **Celsian:** export the app (`export const app = createApp()` or a default export) from `src/app.ts`, `src/index.ts`, `src/server.ts` or `index.ts`, and call `serve()` only when that file runs directly. The bundle is rebuilt on every deploy. `app.task()` and `app.cron()` work differently in a Function; read the deploy's warnings.
- **What:** the `create-what` starter is a Vite SPA. It deploys like any static site.
- **Next.js:** a default app deploys through OpenNext (above). For a static site, add `output: "export"` to `next.config`; `deploy` uploads `out/`. An export has no server, so it may also use Next.js 15, from 15.5.31 on. Features that need a server, such as dynamic route handlers, middleware and the default image optimizer, are not available in an export; `next build` says which one blocks it.

## Monorepos

Each app is its own Vura project, deployed from its own folder. Libraries and shared packages are not deployed on their own.

```sh
npm install                 # or pnpm install, at the root
npm run build --workspaces  # or the repo's own build, e.g. turbo run build
npx vura-platform@latest deploy --cwd apps/api --team <team-slug> --prod --json
npx vura-platform@latest deploy --cwd apps/web --team <team-slug> --prod --json
```

`deploy` at a workspace root (npm, Yarn or pnpm workspaces) that has no build output of its own refuses with `MONOREPO_ROOT` and lists the app folders it found. A root that is an app itself deploys as that app.

**How apps find each other.** Every project gets a stable production URL, `https://<project-slug>-<first 8 characters of the team id>.vura.app`. Deploy the apps that are called first, read their `url` from the JSON result, then give it to the callers:

- Browser code reads it at build time. For Vite, What and Vura client code, put `VITE_API_URL=https://...` in the app's `.env.production` (or the build's environment) and rebuild. The CLI uploads the local build, so a build-time variable set on the platform does not reach it.
- Server code (API routes, a Celsian app) reads it at request time from an env var set on the platform: `printf '%s' "https://api-....vura.app" | vura-platform env set API_URL --stdin --scope production --cwd apps/web`, then redeploy that app.
- A browser calling another app's API needs CORS headers from that API, for example `access-control-allow-origin` set to the caller's URL.
- For URLs that never change, add custom domains (below) and use those.

**Shared env.** Env vars belong to one project. Set a shared value on each project that needs it, in a loop:

```sh
for app in apps/api apps/web; do
  printf '%s' "$SHARED_VALUE" | npx vura-platform@latest env set SHARED_KEY --stdin --scope production --cwd "$app"
done
```

## Env vars and secrets

```sh
printf '%s' "$VALUE" | vura-platform env set KEY --stdin --scope production   # or preview
vura-platform env ls --json        # keys and metadata, never values
vura-platform env rm KEY --scope production
```

- Read secrets from stdin (`--stdin`) or a file (`--from-file`), never as a command argument.
- Serverless code reads them as `process.env.KEY` per request. Celsian and Vura API routes need nothing else.
- A change takes effect on the next deploy. Redeploy after setting them.
- `production` applies to `--prod` deploys, `preview` to the rest.

## Databases and outbound calls

Serverless code runs on Cloudflare Workers. Raw TCP sockets are blocked, so a Postgres or Redis driver that opens a socket fails. Use an HTTP driver: `@neondatabase/serverless` over HTTP, Upstash Redis REST, PlanetScale's HTTP driver, or your database's REST API. A hot server (with approval) can use ordinary drivers.

## Check it worked

1. The deploy result has `"status": "ready"`, and `"live": true`. `live: false` means the edge had not picked it up within 3 minutes. Check again before redeploying.
2. Request the URL and compare the deployment id:

   ```sh
   curl -sI https://<project>.vura.app | grep -i x-vura-deployment-id
   ```

   A new project's URL answers `404 DOMAIN_NOT_CONFIGURED` for up to about two minutes after the first deploy, and a production switch shows the previous deployment for 60 to 90 seconds.
3. Hit one real route per app (an API route, a page) and check the status code.
4. On errors: `vura-platform logs <deployment-id> --source runtime --json` for server code, `--source edge` for requests, `--source build` for the build.

## Domains, rollback and other day-two commands

| Task | Command |
|---|---|
| Add a custom domain | `vura-platform domains add app.example.com --json`, then create the DNS records it prints |
| See how far a domain is | `vura-platform domains verify app.example.com --json`. It goes live by itself once the DNS record is there |
| Send `www` to the main domain | `vura-platform domains add www.example.com --redirect example.com --json` |
| See deployments | `vura-platform deployments --limit 10 --json` |
| Move production to a ready deployment | `vura-platform deployment promote <deployment-id> --json` |
| Roll back production | `vura-platform deployment rollback --json` |
| Purge the edge cache | `vura-platform cache purge --json` |
| Where each route runs | `vura-platform runtime-map <deployment-id> --json` |
| Check setup | `vura-platform doctor --json` |
| Delete a project, such as a test deploy (0.6.1 or later) | `vura-platform projects delete <project-id> --yes`. It waits until the project is gone. If it reaches its time limit (30 minutes, or `--timeout`) it exits with `PROJECT_DELETE_TIMEOUT` while the delete carries on: `projects get <project-id>` returns `PROJECT_NOT_FOUND` once it is gone. Delete only projects you created |

A deploy without `--prod` is a preview at its own URL (the `url` in the result, starting `https://d-`), and leaves production alone.

## When a deploy is refused

With `--json`, a failure prints `{"error": {"code", "message", "nextAction"}}` and exits 1. Follow `nextAction`.

| Code | Meaning | What to do |
|---|---|---|
| `NO_PROJECT` | Nothing links the folder to a project | Pass `--team <team-slug>` (the message lists your teams) or `--project <id>` |
| `MONOREPO_ROOT` | Run from a workspace root | Deploy each app with `--cwd <app-folder>` |
| `NO_BUILD_OUTPUT` | No `dist/`, `out/` or `build/` | Run the app's build first |
| `PROJECT_EXISTS` | The team already has a project with deployments under the folder's name | If it is this app, pass `--name <that-name>`; otherwise pass a new `--name` |
| `NEXT_STANDALONE` | `next.config` sets `output: "standalone"` | Remove it; the app then deploys as one serverless Function |
| `SERVERLESS_NOT_ENABLED` | The API refused serverless code for the project's team. Every team has serverless since 2026-12-11, so this should not happen | Open an issue at [github.com/CelsianJs/vura/issues](https://github.com/CelsianJs/vura/issues) with the team slug and the deployment id. The issue is public: never include a token, `~/.vura/credentials`, a `token.json`, or environment values from build logs |
| `HOT_APPROVAL_REQUIRED` | Part of the app needs an always-on server | `vura-platform hot request --reason "<why>"` and wait for a Vura admin, or move those routes to serverless or static |
| `DEPLOYMENT_FAILED` | Anything else | `vura-platform logs <details.deploymentId> --source build` |

## Limits

| Limit | Value |
|---|---|
| Upload size | 50 MB compressed |
| `deploy` wait | 5 minutes for ready, 20 with a hot server (`--timeout <seconds>` changes it), then up to 2 minutes for the promotion and 3 for the live check |
| Raw TCP from serverless code | Blocked; use HTTP drivers |
| WebSockets, SSE hubs, long-running processes | Hot server only: not open yet, then after approval, on a paid plan |
| Git builds (`deploy --git`, Git push) | Not available until the build machine is live; build locally and upload |

## What only a person can do

- Create the first API token, and sign in with a password, passkey or 2FA.
- Choose and pay for a plan.
- Approve hot compute for a project (a Vura admin).
