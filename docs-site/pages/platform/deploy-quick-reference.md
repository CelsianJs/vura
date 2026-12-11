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

- 0.6.0 and later: `--team` creates or links the project, and the result has `"live": true` once the URL serves it.
- 0.5.0: run `npx vura-platform@latest projects create <name> --team <team-slug> --cwd <app>` first, then deploy without `--team`, then poll the URL for up to 2 minutes.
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
| Vura (static, client, hybrid pages, API routes) | Yes, in a serverless team | Serverless opens to every team |
| Vura `mode: 'server'` pages | No (needs hot approval) | Vura 0.12.0 runs them serverless |
| Celsian | Yes, in a serverless team | Serverless opens to every team |
| Next.js `output: "export"` | Yes | - |
| Next.js default (OpenNext) | From vura-platform 0.6.0, in a serverless team; `next/image` is not resized | Serverless opens to every team |
| WebSockets, SSE hubs, `kind: 'hot'` | Only with hot approval | - |
| Next.js `output: "standalone"` | No (`NEXT_STANDALONE`) | - |
| `deploy --git`, Git push | No | The build machine is live |

## Day two

```sh
printf '%s' "$VALUE" | vura-platform env set KEY --stdin --scope production   # then redeploy
vura-platform logs <deployment-id> --source runtime --json                   # or build, edge
vura-platform deployment rollback --json
vura-platform deployment promote <deployment-id> --json
vura-platform domains add <domain> --json && vura-platform domains verify <domain> --json
```

## Error codes (`--json`, 0.6.0 and later)

`NO_PROJECT`, `PROJECT_EXISTS`, `MONOREPO_ROOT`, `NO_BUILD_OUTPUT`, `NEXT_STANDALONE`, `SERVERLESS_NOT_ENABLED`, `HOT_APPROVAL_REQUIRED`, `DEPLOYMENT_FAILED`. Each comes with a `nextAction`.

## Limits

Upload 50 MB compressed. No raw TCP from serverless code: use HTTP database drivers. A new project's URL can answer `404 DOMAIN_NOT_CONFIGURED` for up to about two minutes.
