# @celsian/vura-vite-plugin

Vite plugin for [Vura](https://vura.io) — API middleware, route watching, and SSR page handling in development.

[![npm version](https://img.shields.io/npm/v/@celsian/vura-vite-plugin)](https://www.npmjs.com/package/@celsian/vura-vite-plugin)

## What it does

`create-vura` defaults to standalone `vura dev`. For Vite, install both packages below. This plugin mounts CelsianJS routes (`src/api`) and task admin (`/__tasks`), handles all four page modes and reloads route modules on save.

Static, server and hybrid pages share Vura hooks, page/layout loaders, redirects, 404s and optional streaming. Hybrid bundles rebuild layouts with serialized loader data. Client pages get a browser shell.

`src/middleware.ts` runs before pages, APIs, and static serving. Server actions under `src/actions` are registered at `/__vura/action`, and their browser imports become fetch stubs instead of shipping server code. The native action endpoint enforces same-origin and CSRF checks, **not user authorization**: middleware skips framework-internal endpoints, so enforce session and permission checks inside your action handlers.

The dev server refuses requests for the files of actions, API routes and middleware, also by Vite's raw and filesystem URLs, and for the server code that `vura build` leaves in `dist/` and `.vura/`. Like any Vite server it hands out most other files of the project, such as a database module in `src/lib/` or a dependency it has bundled together with one of those files, so keep it on your own machine.

Build with `vura build`. The stubs are made for the pages under `src/pages`, not for a client file of your own: `vite build` puts the source of an action that such a file imports into its output.

Shared edits also rebuild APIs and actions and invalidate browser bundles. Rescans retire removed or renamed actions only for this app.

Missed saves on macOS? Try `CHOKIDAR_USEPOLLING=1 vura dev`. Polling costs CPU. Explicit Vite watch settings take precedence.

## Install

```sh
npm install -D vite @celsian/vura-vite-plugin
```

## Minimal example

**vite.config.ts:**

```ts
import { defineConfig } from 'vite';
import { vuraPlugin } from '@celsian/vura-vite-plugin';

export default defineConfig({
  plugins: [vuraPlugin()],
});
```

Pass a `root` option to override the project root if it differs from `process.cwd()`:

```ts
vuraPlugin({ root: '/path/to/project' })
```

If your Vura config changes route directories or defaults, pass its `pages` and `api` options to `vuraPlugin()` when running Vite directly. `vura dev` passes them through automatically.

## Documentation

- [Scaffold and dev server — /ladder/0-create/](https://vura.io/ladder/0-create/)

## License

MIT — and [it will stay MIT](https://github.com/CelsianJs/vura/blob/main/GOVERNANCE.md).
