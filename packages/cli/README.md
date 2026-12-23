# @celsian/vura-cli

CLI for [Vura](https://vura.io) — develop, build, and run tasks for Vura applications.

[![npm version](https://img.shields.io/npm/v/@celsian/vura-cli)](https://www.npmjs.com/package/@celsian/vura-cli)

## What it does

`@celsian/vura-cli` provides the `vura` command for developing, building, inspecting, and deploying Vura projects. It reports effective Function/Dedicated placement, including memory, CPU, timeout, provider-neutral runtime recommendations, confidence, and reasons. Dedicated endpoints can select `nano`, `small`, `medium`, `large`, `xlarge`, `2xlarge`, or `4xlarge` capacity profiles. `create-vura` installs the managed deployment adapter, so `vura deploy` works without a follow-up package install. Self-hosted builds can use the Lambda or Cloudflare adapters. The package was historically named `then`/`thenjs`; the only installed bin is `vura`.

## Install

Installed automatically by `npm create vura@latest`. For manual use:

```sh
npm install @celsian/vura-cli
```

## Minimal example

**package.json** scripts:

```json
{
  "scripts": {
    "dev": "vura dev",
    "build": "vura build"
  }
}
```

Run a task route by name without a live server:

```sh
vura tasks run cleanup
# with input JSON:
vura tasks run cleanup --input '{"dryRun":true}'
```

Inspect runtime placement without deploying:

```sh
vura routes inspect --json
vura runtime advise --json
```

## Commands

| Command | What it does |
|---|---|
| `vura dev` | Start the local development server (`--port`, `--host`) |
| `vura build` | Build the project into `dist/` for production |
| `vura manifest` | Print the routes and pages a build would find |
| `vura routes inspect` | Show where each route runs and why, without deploying |
| `vura runtime advise` | Explain runtime placement recommendations |
| `vura tasks list`, `vura tasks run <name>` | List task routes, or run one now |
| `vura mcp` | Serve the project to coding agents over MCP (stdio) |
| `vura admin` | Launch the local admin dashboard |
| `vura login`, `vura teams`, `vura projects`, `vura deploy` | Work with the Vura Platform |

Every command takes `--help` for its usage and flags, and exits 1 on a flag or subcommand it does not take. `vura manifest`, `vura routes inspect`, `vura runtime advise` and the `list` subcommands take `--json`, and then print only JSON on stdout.

## Coding agents

```sh
claude mcp add vura -- npx @celsian/vura-cli mcp
```

`vura mcp` serves the route manifest, route placement, the task list, `vura build` and every command's help to an MCP client over stdio. Every tool but `vura_build` only reads. The [CLI reference](https://vura.io/reference/cli/) lists the tools.

## Dev reload

Without Vite, `vura dev` watches application files under `src/` and automatically
reloads browser pages after a successful rebuild, including changes to imported
modules and added or deleted routes. This is a full-page reload: browser-local
state resets. It is not state-preserving hot module replacement. Broken edits
are reported in the terminal; the previous working generation stays active
until the edit is fixed. Open hot-route WebSocket clients retain their previous
room registry until they reconnect.

Managed routes choose between scale-to-zero Function compute and persistent
Dedicated compute. Function memory defaults to 1 GiB and supports 1, 4, 6, 8,
and 12 GiB profiles.

(`then` is a shell reserved word — use `vura` in all scripts.)

## Documentation

- [Quick start — /ladder/0-create/](https://vura.io/ladder/0-create/)
- [CLI reference: /reference/cli/](https://vura.io/reference/cli/)
- [Task routes — /ladder/5-tasks/](https://vura.io/ladder/5-tasks/)
- [Self-host — /self-host/](https://vura.io/self-host/)

## License

MIT — and [it will stay MIT](https://github.com/CelsianJs/vura/blob/main/GOVERNANCE.md).
