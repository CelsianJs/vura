# Vura

Vura is an MIT full-stack meta-framework built on What Framework and CelsianJS: static pages, cached SSR, typed API routes, websocket hot routes, and background tasks in one project, self-hostable anywhere.

Docs are versioned at [vura.io](https://vura.io) (defaulting to the latest `v0.13` release at canonical root URLs, with archived `v0.12`, `v0.11`, `v0.10` and `v0.9` snapshots under `/v/0.12/`, `/v/0.11/`, `/v/0.10/` and `/v/0.9/` and agent feeds at `/llms.txt` and `/llms-full.txt`). See the [0.13.2](./docs/releases/v0.13.2.md), [0.13.1](./docs/releases/v0.13.1.md) and [0.13.0](./docs/releases/v0.13.0.md) release notes and the [changelog](./CHANGELOG.md) for changes and upgrade instructions.

## License: MIT, forever

Vura is MIT-licensed and will stay MIT-licensed: no relicensing, ever, and no
framework feature will ever be moved behind the managed platform. Websockets,
cache revalidation, ordinary tasks, and cron run in the self-hosted Node output. This
commitment is written down in [GOVERNANCE.md](./GOVERNANCE.md) and enforced by
[`tests/self-host-audit/`](./tests/self-host-audit/) in CI on every commit.

Deployment targets have different capabilities: see the [support matrix](https://vura.io/self-host/).
Standalone task state and waits are in-process, not restart-durable. The shipped
durable broker and step suspend/resume currently require the managed platform;
standalone durable execution remains a portability gap.

## Install

```sh
pnpm add @celsian/vura-core @celsian/vura-cli @celsian/vura-adapter-vura
```

The CLI exposes `vura` as the installed command (supporting `--version`/`-v`, per-subcommand `vura <command> --help`, strict unknown-flag checks, and `vura mcp` for coding agents). The package was historically named `then`/`thenjs`; `then` is a shell reserved word and was never a safe script name. Only `vura` ships as a bin; use it in all scripts.

## Requirements

- Node.js 20, 22, 24 or 26 (`engines.node` is `>=20`; CI tests all four)
- pnpm 10.11.0 (the version pinned by `packageManager`)

Recommended activation on fresh machines:

```sh
corepack enable
corepack prepare pnpm@10.11.0 --activate
pnpm install --frozen-lockfile
```

## Quick start

```sh
pnpm create vura@latest my-app
cd my-app
pnpm dev
pnpm build
```

`create-vura` treats dependency installation as part of a successful scaffold. If install fails, the command exits non-zero after writing the files so registry or namespace-access problems cannot be missed. Pass `--no-install` explicitly to inspect or test the starter shape without installing:

```sh
npx create-vura my-app --no-install
```

The generated scripts:

```json
{
  "scripts": {
    "dev": "vura dev",
    "build": "vura build",
    "typecheck": "tsc --noEmit"
  }
}
```

The scaffold installs `typescript` and `@types/node` as dev dependencies, and its `tsconfig.json` lists `node` in `types`, so code that reads `process.env` type-checks.

The generated project includes managed deployment support. After linking a
project and building it, `vura deploy` uploads a preview and `vura deploy
--prod` targets production. Self-hosting remains available through the Node,
Cloudflare, and Lambda build outputs.

The managed service is in private beta; [signup](https://app.vura.io/signup)
requires an access code. Installing the adapter does not grant service access.

API endpoints and tasks default to scale-to-zero Function compute at 1 GiB;
selectable Function profiles are 1, 4, 6, 8, and 12 GiB. Dedicated is the
persistent path for WebSockets, process-local state, and latency-sensitive
always-warm endpoints. Dedicated capacity uses provider-neutral profiles from
`nano` through `4xlarge`, or explicit memory and CPU values where supported.

## Deploy today

### Node / VPS / Fly / Railway

The default build emits a standalone Node server at `dist/server/entry.js` and static assets under `dist/static`.

```sh
pnpm install --frozen-lockfile
pnpm build
PORT=3000 NODE_ENV=production node dist/server/entry.js
```

Set runtime environment variables in your host dashboard, then health-check your deployed URL. The generated server serves API routes, server/hybrid pages, and static/client pages from one process.

### Cloudflare Workers

Use the Cloudflare adapter when you want Worker artifacts instead of the Node server:

```sh
pnpm add @celsian/vura-adapter-cloudflare
# configure vura.config.js with the adapter
pnpm build
cd dist/cloudflare
wrangler deploy
```

Cloudflare route handlers intentionally receive the same conservative `req`/`reply` shim as other generated targets, plus Cloudflare-only escape hatches on `req.__cf_env` and `req.__cf_ctx`. Keep this runtime surface narrow until a concrete adapter use case needs a first-class API; widening the shim would become public API surface that must work across Worker, Node, and managed Vura Platform deployments.

### AWS Lambda / SAM

Use the Lambda adapter for API Gateway/Lambda packaging:

```sh
pnpm add @celsian/vura-adapter-lambda
# configure vura.config.js with the adapter
pnpm build
sam deploy --guided --template-file dist/template.yaml
```


## Page modes and build output

`vura build` uses a content-addressed incremental build cache under `.vura/cache/build` (set `VURA_NO_CACHE=1` to bypass) with parallel Brotli/gzip precompression, atomic staging publication, and deployable build-time output for every non-server page mode:

- `static` pages prerender to `dist/static/<route>/index.html` with no framework JavaScript added.
- `client` pages prerender a loading shell and emit a browser module under `dist/static/_then/pages/*.js`; the HTML references that module.
- `hybrid` pages prerender HTML and emit a matching browser module under `dist/static/_then/pages/*.js` for hydration/island code.
- `server` pages remain runtime-rendered by `dist/server/entry.js`.

The generated Node server serves API routes and server-mode runtime pages, then
falls back to `dist/static` for static, client, and prerendered hybrid pages.
All targets (Node, `dist/functions/`, Cloudflare Workers, and AWS Lambda) preserve
raw `Response` headers and `Set-Cookie` values merged from `reply.header()` or
`cookieSession`, pass repeated query parameters as arrays (`queryFromUrl`),
escape HTML/URL/inline-`<style>` output in `documentShell`, and reject malformed
`Host` headers and protocol-relative targets with `400 Bad Request`. Task admin
and local admin endpoints validate secrets in constant time (`VURA_TASK_SECRET`,
`X-Vura-Admin-Token`, with legacy `THEN_*` aliases supported).
Cloudflare and Lambda support these page modes, but do not execute
`src/middleware.ts` or server actions; enforce authorization inside handlers and
loaders on those targets. See the [target limitations](https://vura.io/self-host/).

### Build performance (measured)

Measured on **2026-12-08** (`a1f001e`, Linux x64, AMD Ryzen AI Max+ 395, Node.js `v22.23.5`) with the contract-validated build matrix (`node benchmarks/build-matrix/run.mjs --cells small-static,small-hybrid,medium-hybrid,large-hybrid --json`); warm timings are the median of 3 consecutive `vura build` runs on the generated fixture with `.vura/cache/build` populated:

| Matrix cell | Workload | Cold build | Warm build (median, n=3) |
| --- | --- | ---: | ---: |
| `small-static` | 1 static page, 100 KB asset | 204 ms | 136 ms |
| `small-hybrid` | 4 pages (all modes), 4 API/task routes, 100 KB asset | 279 ms | 145 ms |
| `medium-hybrid` | 10 pages, 20 API/task routes, WebSocket, 5 MB asset | 314 ms | 156 ms |
| `large-hybrid` | 50 pages, 100 API/task routes, WebSocket/streaming, 50 MB asset | 460 ms | 206 ms |

## Packages

- `@celsian/vura-contract`: dependency-free legacy/v1 manifest validation and capability evaluation ([contract and rollout guide](packages/contract/README.md)); introduced in 0.8.2 and used by Node build/server-entry readers from 0.8.3.
- `@celsian/vura-core`: manifest scanning, incremental build pipeline, generated production server, and runtime helpers (`defineConfig` via `@celsian/vura-core/config`, build helpers via `@celsian/vura-core/build`).
- `@celsian/vura-cli`: `vura` command-line interface with `--version`/`-v`, per-subcommand `--help`, `vura mcp`, and exported TypeScript types.
- `create-vura`: project scaffolder (`npm create vura@latest my-app`, with `--version`/`-v` and strict flag validation).
- `@celsian/vura-adapter-lambda`: AWS Lambda/API Gateway deployment artifacts with `realpath` asset containment, binary base64 handling, and EventBridge scheduled tasks.
- `@celsian/vura-adapter-cloudflare`: Cloudflare Workers deployment artifacts with Workers Static Assets and scheduled tasks.
- `@celsian/vura-adapter-vura`: managed Vura preview and production deployment with structured error throwing (`vura login`, `VURA_PROJECT_ID` / `vura projects create`).
- `@celsian/vura-vite-plugin`: Vite integration exporting `vuraPlugin` (`thenPlugin` kept as a deprecated alias).
- `@celsian/vura-compiler`: pure JavaScript static route/page scanner and JSX import prepender.
- `@celsian/vura-compiler-native` (private prototype): SWC-based Rust route scanner and native watcher (unpublished, source-only).

## Community and governance

- [CONTRIBUTING.md](./CONTRIBUTING.md)
- [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md)
- [SECURITY.md](./SECURITY.md)
- [GOVERNANCE.md](./GOVERNANCE.md)

## Release checks

Before publishing, run:

```sh
corepack enable
corepack prepare pnpm@10.11.0 --activate
pnpm install --frozen-lockfile
pnpm release:check
```

To bypass a mismatched local Corepack/global pnpm toolchain, run the same gate with Node 22 and the pinned pnpm directly:

```sh
npx -p node@22 -p pnpm@10.11.0 pnpm install --frozen-lockfile
npx -p node@22 -p pnpm@10.11.0 pnpm release:check
```

`pnpm release:check` runs the full local gate: private-package assertions, hygiene lint, build, tests, production audit, packed publish smoke, tracked tarball-size limits, npm publish dry-run, whitespace checks, and a clean git tree assertion.

Do not publish from an unverified or dirty release tree. Run `pnpm release:check` first, then follow [RELEASING.md](./RELEASING.md). Before any upload, real publishing requires explicit account-level `read-write` access to every planned package, including unscoped `create-vura`. Missing or read-only access stops the batch; resolve the specific package access rather than granting broad namespace control. This preflight does not prove granular-token or package 2FA permissions. First publication of a new package requires a separately reviewed bootstrap; there is no skip-preflight flag.
