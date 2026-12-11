<!-- description: The commands, flags, env vars and error codes for deploying to the Vura Platform from an agent, on one page. -->
# Deploy quick reference

The short form of [Deploy with an agent](/platform/deploy-with-an-agent). Status on 2026-12-11.

## Deploy

```sh
npx vura-platform@latest whoami --json                 # account and team slugs
npm run build                                          # in the app folder; skip for Celsian and default Next.js
npx vura-platform@latest deploy --cwd <app> --team <team-slug> --prod --json
curl -sI <url> | grep -i x-vura-deployment-id          # must name the new deployment id
```

- Needs `vura-platform` 0.6.0 or later. `--team` creates or links the project, and the result has `"live": true` once the URL serves it.
- Monorepo: one project per app. Build, then deploy each app folder with `--cwd`.
- Without `--prod`: a preview at its own URL. Production is untouched.

## Auth and selection

| Setting | Flag | Env var | File |
|---|---|---|---|
| Token | `--token` | `VURA_TOKEN` | `~/.vura/credentials` (written by `vura-platform login`) |
| Project | `--project <id>` | `VURA_PROJECT_ID` | `<app>/.vura/project.json` |
| Team for a new project | `--team <slug>` | `VURA_TEAM` | - |
| API | `--api-url` | `VURA_API_URL` | default `https://api.vura.io` |

## What deploys today

| App | Works today | Changes when |
|---|---|---|
| Static, React, Vite, What SPA | Yes | - |
| Vura (static, client, hybrid pages, API routes) | Yes | - |
| Vura `mode: 'server'` pages | Yes on Vura 0.12.0 or later (serverless); 0.11 or older is refused `HOT_APPROVAL_REQUIRED` | - |
| Celsian | Yes | - |
| Next.js `output: "export"` | Yes | - |
| Next.js default (OpenNext) | Yes; `next/image` is not resized; `cacheComponents` pages do not regenerate (remove it, the `'use cache'` directives and their `cacheLife`/`cacheTag` calls, then use `revalidate`) | OpenNext supports Cache Components; image resizing |
| WebSockets, SSE hubs, `kind: 'hot'` | Only with hot approval and a paid plan | - |
| Next.js `output: "standalone"` | No (`NEXT_STANDALONE`) | - |
| `deploy --git`, Git push | No | The build machine is live |

## Day two

```sh
printf '%s' "$VALUE" | vura-platform env set KEY --stdin --scope production   # then redeploy
vura-platform logs <deployment-id> --source runtime --json                   # or build, edge
vura-platform deployment rollback --json
vura-platform deployment promote <deployment-id> --json
vura-platform domains add <domain> --json && vura-platform domains verify <domain> --json
vura-platform projects delete <project-id> --yes                             # 0.6.1 or later; waits until it is gone
```

## Error codes (`--json`)

`NO_PROJECT`, `PROJECT_EXISTS`, `MONOREPO_ROOT`, `NO_BUILD_OUTPUT`, `NEXT_STANDALONE`, `SERVERLESS_NOT_ENABLED`, `HOT_APPROVAL_REQUIRED`, `DEPLOYMENT_FAILED`. Each comes with a `nextAction`.

## Limits

Upload 50 MB compressed. No raw TCP from serverless code: use HTTP database drivers. A new project's URL can answer `404 DOMAIN_NOT_CONFIGURED` for up to about two minutes.
