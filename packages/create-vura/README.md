# create-vura

Scaffold a new [Vura](https://vura.io) project.

[![npm version](https://img.shields.io/npm/v/create-vura)](https://www.npmjs.com/package/create-vura)

## What it does

`create-vura` writes a ready-to-run Vura scaffold and installs dependencies. Dependency installation is part of a successful scaffold: if `npm install` fails (e.g. the `@celsian/` scope is not yet accessible to you), the command exits non-zero so the problem is not silently swallowed. Pass `--no-install` to write the files without installing.

## Usage

```sh
npm create vura@latest my-app
# skip dependency install
npm create vura@latest my-app -- --no-install
# add the opt-in hot WebSocket route and the scheduled task example
npm create vura@latest my-app -- --hot --tasks
```

The default scaffold deploys on Vura's free tier: static pages, a client page,
and Function routes that scale to zero. `--hot` adds a WebSocket route on
dedicated, always-on compute, which needs a paid plan in production. `--tasks`
adds a scheduled task route.

## Scaffold tree

```
my-app/
├── package.json
├── vura.config.js
├── tsconfig.json
├── .gitignore
├── README.md
├── AGENTS.md
├── CLAUDE.md
└── src/
    ├── styles.ts         # shared CSS tokens and styles
    ├── api/
    │   ├── hello.ts      # serverless GET route
    │   ├── health.ts     # health-check route
    │   ├── chat.ts       # --hot: WebSocket route on dedicated compute
    │   └── cleanup.ts    # --tasks: task route (kind: 'task', cron)
    └── pages/
        ├── index.tsx
        ├── about.tsx
        └── dashboard.tsx
```

## Next steps

```sh
cd my-app
npm run dev        # starts the standalone Vura dev server (or Vite if installed)
npm run build      # builds for production
npm run typecheck  # runs tsc --noEmit
```

## Documentation

- [Quick start (/ladder/0-create/)](https://vura.io/ladder/0-create/)

## License

MIT, and [it will stay MIT](https://github.com/CelsianJs/vura/blob/main/GOVERNANCE.md).
