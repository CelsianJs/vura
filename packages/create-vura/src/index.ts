#!/usr/bin/env node

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { agentsMd, CLAUDE_MD } from './agents.js';

interface CreateVuraPackageMetadata {
  version?: string;
  vuraScaffold?: {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    vuraPackages?: string[];
  };
}

function readJsonFile<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function findPackageJson(startDir: string): string | null {
  let dir = startDir;
  while (true) {
    const candidate = path.join(dir, 'package.json');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** create-vura's own package.json path and contents. */
function ownPackageMetadata(): { packageJsonPath: string | null; packageJson: CreateVuraPackageMetadata | null } {
  const packageJsonPath = findPackageJson(path.dirname(fileURLToPath(import.meta.url)));
  return { packageJsonPath, packageJson: packageJsonPath ? readJsonFile<CreateVuraPackageMetadata>(packageJsonPath) : null };
}

function findWorkspacePackageVersion(packageName: string, ownPackageJsonPath: string): string | null {
  const packagesDir = path.dirname(path.dirname(ownPackageJsonPath));
  if (path.basename(packagesDir) !== 'packages') return null;

  for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const packageJson = readJsonFile<{ name?: string; version?: string }>(path.join(packagesDir, entry.name, 'package.json'));
    if (packageJson?.name === packageName && packageJson.version) return packageJson.version;
  }

  return null;
}

function getScaffoldDependencyVersions(): Record<string, string> {
  const { packageJsonPath, packageJson } = ownPackageMetadata();
  if (!packageJsonPath) {
    throw new Error('Unable to locate create-vura package metadata for scaffold dependency versions');
  }

  const ownVersion = packageJson?.version;
  if (!packageJson || !ownVersion) {
    throw new Error(`${packageJsonPath} must define a version for scaffold dependency versions`);
  }

  const scaffoldDependencies = packageJson.vuraScaffold?.dependencies ?? {};
  const whatFrameworkVersion = scaffoldDependencies['what-framework'];
  if (!whatFrameworkVersion) {
    throw new Error(`${packageJsonPath} must define vuraScaffold.dependencies["what-framework"]`);
  }

  const vuraPackages = packageJson.vuraScaffold?.vuraPackages ?? ['@celsian/vura-core', '@celsian/vura-cli'];
  const dependencies: Record<string, string> = { 'what-framework': whatFrameworkVersion };
  for (const packageName of vuraPackages) {
    dependencies[packageName] = findWorkspacePackageVersion(packageName, packageJsonPath) ?? ownVersion;
  }

  return dependencies;
}

/**
 * TypeScript and the Node types, so `npm run typecheck` works and a docs
 * sample that reads `process.env` compiles in a new app.
 */
function getScaffoldDevDependencies(): Record<string, string> {
  const { packageJsonPath, packageJson } = ownPackageMetadata();
  const devDependencies = packageJson?.vuraScaffold?.devDependencies;
  if (!devDependencies?.typescript || !devDependencies['@types/node']) {
    throw new Error(`${packageJsonPath ?? 'create-vura package.json'} must define vuraScaffold.devDependencies for typescript and @types/node`);
  }
  return { ...devDependencies };
}

// ─── Colors ──────────────────────────────────────────────────────────
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;

function quoteShellPath(value: string): string {
  if (value.startsWith('-')) value = `./${value}`;
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// ─── Argument Parsing ────────────────────────────────────────────────
interface Args {
  projectName: string | null;
  dryRun: boolean;
  noInstall: boolean;
  help: boolean;
  version: boolean;
  hot: boolean;
  tasks: boolean;
  unknownFlag: string | null;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { projectName: null, dryRun: false, noInstall: false, help: false, version: false, hot: false, tasks: false, unknownFlag: null };
  for (const arg of argv.slice(2)) {
    if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--hot') out.hot = true;
    else if (arg === '--tasks') out.tasks = true;
    else if (arg === '--no-install') out.noInstall = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--version' || arg === '-v') out.version = true;
    else if (arg.startsWith('-')) out.unknownFlag ??= arg;
    else out.projectName = arg;
  }
  return out;
}

// ─── Prompt ──────────────────────────────────────────────────────────
function prompt(question: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

// ─── Package Manager Detection ───────────────────────────────────────
function detectPackageManager(): 'pnpm' | 'yarn' | 'npm' {
  const userAgent = process.env.npm_config_user_agent ?? '';
  if (userAgent.startsWith('pnpm')) return 'pnpm';
  if (userAgent.startsWith('yarn')) return 'yarn';
  return 'npm';
}


// Hot-route example: real-time chat room via WebSocket (`--hot`).
// State is per-process (no Redis). Multi-instance deployments need an
// external message bus — see vura docs for multi-instance hot routes.
const HOT_CHAT_ROUTE = `import type { HotPeer, HotRequest } from '@celsian/vura-core';

// Dedicated compute enables the persistent WebSocket upgrade path.
// The ws package must be installed: npm install ws
export const route = { compute: { class: 'dedicated' } };

/**
 * Called once per WebSocket connection on open.
 *
 * peer.send(data)            — send string or ArrayBuffer to this peer
 * peer.broadcast(data)       — send to all peers on this path (excludes sender by default)
 * peer.on('message', cb)     — called on each incoming frame
 * peer.on('close', cb)       — called when the connection closes
 * peer.close(code?, reason?) — close this connection
 *
 * req.params  — path params (e.g. { room: 'lobby' } for /api/chat/:room)
 * req.query   — URLSearchParams from the upgrade URL
 *
 * State is per-process. For multi-instance deployments use an external
 * message bus (e.g. Redis pub/sub) to fan out across instances.
 */
export function websocket(peer: HotPeer, req: HotRequest) {
  const room = req.params['room'] ?? 'lobby';

  peer.send(\`Welcome to room "\${room}" (id: \${peer.id})\`);
  peer.broadcast(\`User \${peer.id} joined "\${room}"\`);

  peer.on('message', (data) => {
    // Echo back to sender, then broadcast to the rest of the room.
    peer.send(\`You: \${data}\`);
    peer.broadcast(\`[\${room}] \${peer.id}: \${data}\`);
  });

  peer.on('close', (code, reason) => {
    // code 1001 = server going away (SIGTERM drain). Normal — no need to alert.
    peer.broadcast(\`User \${peer.id} left "\${room}" (\${code})\`);
  });
}
`;

// Scheduled-task example: nightly cleanup via celsian cron (`--tasks`).
// Run manually: vura tasks run cleanup
const CLEANUP_TASK_ROUTE = `// kind: 'task' marks this file as a background task route.
// It is NOT exposed as a regular HTTP endpoint — calls go through /__tasks.
export const route = {
  kind: 'task',
  compute: { class: 'function', memory: '1gb' },
  retries: 2,
  timeout: 60_000,
};

// Cron expression: run at 03:00 UTC every day.
// Vura reads this field and registers the schedule with the celsian cron engine.
// To trigger manually: vura tasks run cleanup
// To trigger via HTTP:  POST /__tasks/cleanup  (requires THEN_TASK_SECRET bearer token)
export const schedule = '0 3 * * *';

/**
 * The POST export is the task handler.
 * ctx.attempt — current attempt number (1-based)
 * ctx.input   — { _cron: true } on scheduled runs; parsed JSON body on manual POST triggers
 */
export async function POST(ctx: { attempt: number; input: unknown }) {
  console.log(\`[cleanup] starting attempt \${ctx.attempt}\`);

  // Replace with your actual cleanup logic:
  const deletedCount = 0; // e.g. await db.deleteExpiredSessions();

  console.log(\`[cleanup] done — deleted \${deletedCount} records\`);
  return { deletedCount };
}
`;

// ─── File Templates ──────────────────────────────────────────────────
/**
 * Optional examples. The default scaffold deploys on Vura's free tier: static
 * pages plus scale-to-zero Function routes. A hot (dedicated, always-on) route
 * is the paid tier and a task route runs on its own machine, so both are
 * opt-in rather than something every new app needs a card to deploy.
 */
export interface ScaffoldOptions {
  /** Add the dedicated WebSocket chat route (`src/api/chat.ts`) and `ws`. */
  hot?: boolean;
  /** Add the scheduled cleanup task route (`src/api/cleanup.ts`). */
  tasks?: boolean;
}

export function getFiles(projectName: string, options: ScaffoldOptions = {}): Record<string, string> {
  const files = getBaseFiles(projectName, options);
  if (options.hot) {
    const packageJson = JSON.parse(files['package.json']);
    packageJson.dependencies = { ...packageJson.dependencies, 'ws': '^8.23.1' };
    files['package.json'] = JSON.stringify(packageJson, null, 2) + '\n';
    files['src/api/chat.ts'] = HOT_CHAT_ROUTE;
  }
  if (options.tasks) files['src/api/cleanup.ts'] = CLEANUP_TASK_ROUTE;
  files['AGENTS.md'] = agentsMd(projectName, options);
  files['CLAUDE.md'] = CLAUDE_MD;
  return files;
}

function getBaseFiles(projectName: string, options: ScaffoldOptions): Record<string, string> {
  return {
    'package.json': JSON.stringify(
      {
        name: projectName,
        version: '0.1.0',
        private: true,
        type: 'module',
        scripts: {
          dev: 'vura dev',
          build: 'vura build',
          typecheck: 'tsc --noEmit',
        },
        dependencies: getScaffoldDependencyVersions(),
        devDependencies: getScaffoldDevDependencies(),
      },
      null,
      2
    ) + '\n',

    'vura.config.js': `import { defineConfig } from '@celsian/vura-core/config';

export default defineConfig({});
`,

    'tsconfig.json': JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'Node16',
          moduleResolution: 'Node16',
          jsx: 'react-jsx',
          jsxImportSource: 'what-framework',
          strict: true,
          esModuleInterop: true,
          skipLibCheck: true,
          types: ['node'],
          outDir: 'dist',
          rootDir: 'src',
        },
        include: ['src'],
      },
      null,
      2
    ) + '\n',

    '.gitignore': `node_modules/
dist/
.then/
*.log
.DS_Store
.env
.env.*
`,

    'README.md': `# ${projectName}

A [Vura](https://vura.io) app: What Framework pages plus file-based API routes.

\`\`\`sh
npm run dev     # http://127.0.0.1:3000
npm run build   # writes dist/ (pages, Functions, manifest.json)
npm run typecheck  # tsc --noEmit
\`\`\`

## What deploys where

${options.hot ? 'The chat route requires hot approval and an active paid plan on Vura.' : "The default pages and Functions run on Vura's free tier."}

| File | Runs as |
|---|---|
| \`src/pages/index.tsx\`, \`src/pages/about.tsx\` | static HTML |
| \`src/pages/dashboard.tsx\` | client page |
| \`src/api/hello.ts\`, \`src/api/health.ts\` | Functions (scale to zero) |
${options.hot ? '| `src/api/chat.ts` | Dedicated WebSocket route |\n' : ''}${options.tasks ? '| `src/api/cleanup.ts` | Scheduled task |\n' : ''}

## Deploy

\`npm run build\` writes a Node server to \`dist/\`. Start it with
\`NODE_ENV=production node dist/server/entry.js\` (guides: https://vura.io/self-host/).

To deploy to the Vura Platform instead:

\`\`\`sh
npx vura login
npx vura projects create ${projectName}
npm run build
npx vura deploy
\`\`\`

## Hot routes (opt-in, approval and paid plan)

A hot route runs on a dedicated, always-on server. Use one for WebSockets,
in-memory state, or work that cannot cold start. Mark the route file:

\`\`\`ts
export const route = { compute: { class: 'dedicated' } };
\`\`\`

Deploying a hot route to Vura needs hot approval for the project and an active paid plan. To start from a
working WebSocket example, scaffold with \`npm create vura@latest my-app -- --hot\`.

## Tasks (opt-in)

Background and scheduled tasks are routes with \`kind: 'task'\`. Scaffold with
\`--tasks\` for a nightly cleanup example, or see https://vura.io/ladder/5-tasks/.
`,

    'src/api/hello.ts': `import type { CelsianRequest, CelsianReply } from '@celsian/vura-core';

// Function is the safe default: scale-to-zero compute with 1 GiB of memory.
export const route = { compute: { class: 'function', memory: '1gb' } };

export function GET(req: CelsianRequest, reply: CelsianReply) {
  return reply.json({ message: 'Hello from Vura!' });
}
`,

    'src/api/health.ts': `import type { CelsianRequest, CelsianReply } from '@celsian/vura-core';

// A plain request/response endpoint belongs on scale-to-zero Function compute.
export const route = { compute: { class: 'function', memory: '1gb' } };

// Seconds since this instance served its first request. The start is taken on
// that request, not when the module loads: Cloudflare Workers (where Vura runs
// serverless routes) report Date.now() as 0 during module load.
let startedAt: number | undefined;

export function GET(req: CelsianRequest, reply: CelsianReply) {
  const now = Date.now();
  startedAt ??= now;
  return reply.json({ status: 'ok', uptime: Math.round((now - startedAt) / 1000) });
}
`,

    // Baseline stylesheet shared by every page. Imported once and passed to
    // each page's `page.styles`, so the default look-and-feel — typography,
    // buttons, inputs, links, code — lives in ONE place instead of being
    // duplicated per page. Dependency-free, system fonts, light + dark via
    // prefers-color-scheme. Edit this file to restyle the whole app.
    'src/styles.ts': `export const baseStyles = \`
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --surface: #f6f7f9;
  --fg: #18181b;
  --muted: #6b7280;
  --border: #e4e4e7;
  --accent: #0e7490;
  --accent-fg: #ffffff;
  --accent-hover: #155e75;
  --code-bg: #f4f4f5;
  --radius: 8px;
  --font: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif, 'Apple Color Emoji', 'Segoe UI Emoji';
  --mono: ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0b0c0e;
    --surface: #15171a;
    --fg: #e6e7e9;
    --muted: #9ca3af;
    --border: #26282d;
    --accent: #22d3ee;
    --accent-fg: #06121a;
    --accent-hover: #67e8f9;
    --code-bg: #1a1d21;
  }
}

* { box-sizing: border-box; }

body {
  margin: 0;
  font-family: var(--font);
  background: var(--bg);
  color: var(--fg);
  line-height: 1.6;
  -webkit-font-smoothing: antialiased;
}

#app {
  max-width: 42rem;
  margin: 0 auto;
  padding: 3rem 1.5rem 4rem;
}

h1 { font-size: 2rem; font-weight: 700; letter-spacing: -0.02em; margin: 0 0 0.5rem; }
h2 { font-size: 1.35rem; font-weight: 650; margin: 2rem 0 0.75rem; }
p { margin: 0 0 1rem; }

a { color: var(--accent); text-decoration: none; font-weight: 500; }
a:hover { text-decoration: underline; }

nav {
  margin-top: 2rem;
  padding-top: 1.25rem;
  border-top: 1px solid var(--border);
  color: var(--muted);
}

code {
  font-family: var(--mono);
  font-size: 0.9em;
  background: var(--code-bg);
  padding: 0.15em 0.4em;
  border-radius: 5px;
  border: 1px solid var(--border);
}

button {
  font: inherit;
  font-weight: 550;
  color: var(--accent-fg);
  background: var(--accent);
  border: 1px solid transparent;
  border-radius: var(--radius);
  padding: 0.5rem 1rem;
  cursor: pointer;
  transition: background 120ms ease, transform 60ms ease;
}
button:hover { background: var(--accent-hover); }
button:active { transform: translateY(1px); }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

input, textarea, select {
  font: inherit;
  color: var(--fg);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.5rem 0.75rem;
}
input:focus, textarea:focus, select:focus {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
  border-color: transparent;
}

.counter {
  display: flex;
  align-items: center;
  gap: 1rem;
  margin: 1.5rem 0;
}
.counter span {
  font-variant-numeric: tabular-nums;
  font-size: 1.5rem;
  font-weight: 600;
  min-width: 2ch;
  text-align: center;
}
\`;
`,

    'src/pages/index.tsx': `import { baseStyles } from '../styles.js';

export const page = { mode: 'static', title: 'Home — ${projectName}', styles: [baseStyles] };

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
`,

    'src/pages/about.tsx': `import { baseStyles } from '../styles.js';

export const page = { mode: 'static', title: 'About — ${projectName}', styles: [baseStyles] };

export default function AboutPage() {
  return (
    <div class="about">
      <h1>About</h1>
      <p>This project was scaffolded with <code>create-vura</code>.</p>
      <p>
        Vura is a full-stack meta-framework combining{' '}
        <strong>What Framework</strong> for the UI with file-based API routes.
      </p>
      <nav>
        <a href="/">Home</a>
        {' | '}
        <a href="/dashboard">Dashboard</a>
      </nav>
    </div>
  );
}
`,

    'src/pages/dashboard.tsx': `import { useSignal } from 'what-framework';
import { useFetch } from 'what-framework/data';
import { baseStyles } from '../styles.js';

export const page = { mode: 'client', title: 'Dashboard — ${projectName}', styles: [baseStyles] };

export default function DashboardPage() {
  const count = useSignal(0);

  // The full-stack loop: this client page calls the /api/hello route and
  // renders the response. useFetch handles the request lifecycle for you —
  // loading, error, and data are reactive getters, so there's no manual
  // lifecycle + fetch + signal wiring to maintain. See the data-fetching docs
  // for useQuery / useSWR / createResource and when to reach for each.
  const hello = useFetch<{ message: string }>('/api/hello');

  return (
    <div class="dashboard">
      <h1>Dashboard</h1>
      <p>This page runs in client mode — fully interactive.</p>
      <p>
        From <code>/api/hello</code>:{' '}
        <strong>
          {() =>
            hello.isLoading()
              ? 'Loading…'
              : hello.error()
                ? 'Failed to load'
                : hello.data()?.message}
        </strong>
      </p>
      <div class="counter">
        <button onClick={() => count.set(count() - 1)}>-</button>
        <span>{() => count()}</span>
        <button onClick={() => count.set(count() + 1)}>+</button>
      </div>
      <nav>
        <a href="/">Home</a>
        {' | '}
        <a href="/about">About</a>
      </nav>
    </div>
  );
}
`,
  };
}

// ─── Main ────────────────────────────────────────────────────────────
async function main() {
  const args = parseArgs(process.argv);

  if (args.help) {
    console.log(`
${bold('create-vura')} — Scaffold a new Vura project

${bold('Usage:')}
  npm create vura@latest ${dim('[path]')}
  npm create vura@latest my-app -- --hot --tasks
  pnpm create vura@latest ${dim('[path]')}
  npx create-vura ${dim('[path]')}

${dim('  [path] is where the project goes: a name (my-app), a nested path')}
${dim('  (apps/shop), an absolute path, or . for the current directory.')}
${dim('  The package is named after the last segment.')}

${bold('Options:')}
  --hot          Add a hot WebSocket route (dedicated compute; on Vura, needs approval and a paid plan)
  --tasks        Add a scheduled background task route
  --dry-run      Print what would be created without writing files
  --no-install   Write files but skip dependency installation
  -v, --version  Show package version
  -h, --help     Show this help message
`);
    process.exit(0);
  }

  if (args.version) {
    console.log(`create-vura v${ownPackageMetadata().packageJson?.version ?? '0.0.0'}`);
    process.exit(0);
  }

  if (args.unknownFlag) {
    console.error(red(`  Error: Unknown flag: ${args.unknownFlag}`));
    console.error(dim('  Run `create-vura --help` for supported options.'));
    process.exit(1);
  }

  console.log();
  console.log(bold(cyan('  create-vura')) + dim(' — scaffold a new Vura project'));
  console.log();

  // 1. Get project name
  let projectName = args.projectName;
  if (!projectName) {
    projectName = await prompt(cyan('  Project name: '));
    if (!projectName) {
      console.log(red('  Error: Project name is required.'));
      process.exit(1);
    }
  }

  // The argument is a target path, the way `npm create vite my-app` and every
  // other scaffolder treats it: `create-vura ../apps/shop` writes to
  // ../apps/shop, and `create-vura .` scaffolds into the current directory.
  // Sanitizing the whole argument would delete the slashes and dots along with
  // everything else illegal in a package name, so `create-vura /tmp/my-app`
  // quietly produced a directory called `tmpmy-app` in the current directory,
  // which is neither the name nor the place the user asked for.
  const targetDir = path.resolve(process.cwd(), projectName);

  // Only the package name needs sanitizing, and it comes from the last segment.
  const packageName = path
    .basename(targetDir)
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9\-_]/g, '');
  if (!packageName) {
    console.log(red(`  Error: "${projectName}" leaves no usable package name.`));
    console.log(dim('  A package name may contain letters, digits, hyphens and underscores.'));
    process.exit(1);
  }
  // What to print in "cd <here>". A relative path when the target is inside the
  // current directory, the absolute path when it is not: a `cd` line made of
  // fifteen `../` segments is not something anyone should paste.
  const relativeToCwd = path.relative(process.cwd(), targetDir);
  const displayPath = relativeToCwd === ''
    ? '.'
    : relativeToCwd.startsWith('..')
      ? targetDir
      : relativeToCwd;
  projectName = packageName;

  // 2. Check if directory exists
  if (fs.existsSync(targetDir) && !args.dryRun) {
    const contents = fs.readdirSync(targetDir);
    if (contents.length > 0) {
      console.log(red(`  Error: Directory "${displayPath}" already exists and is not empty.`));
      process.exit(1);
    }
  }

  // 3. Generate files
  const files = getFiles(projectName, { hot: args.hot, tasks: args.tasks });
  const pm = detectPackageManager();
  // Newer pnpm requires an explicit install-script decision. esbuild's
  // platform binary is an optional dependency; never authorize arbitrary
  // scripts or shadow the package policy of a parent workspace.
  if (pm === 'pnpm' && Number(process.env.npm_config_user_agent?.match(/^pnpm\/(\d+)/)?.[1]) >= 11) {
    let dir = targetDir;
    while (!fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) {
      const parent = path.dirname(dir);
      if (parent === dir) {
        files['pnpm-workspace.yaml'] = 'allowBuilds:\n  esbuild: false\n';
        break;
      }
      dir = parent;
    }
  }

  if (args.dryRun) {
    console.log(yellow('  --dry-run mode: no files will be created.\n'));
    console.log(bold(`  Would create project in: ${targetDir}\n`));
    console.log(bold('  Files:'));
    for (const filePath of Object.keys(files).sort()) {
      console.log(green(`    ${displayPath === '.' ? '' : displayPath + '/'}${filePath}`));
    }
    console.log();
    console.log(dim(`  Total: ${Object.keys(files).length} files`));
    console.log();
    return;
  }

  console.log(dim(`  Creating project in ${targetDir}\n`));

  for (const [filePath, content] of Object.entries(files)) {
    const fullPath = path.join(targetDir, filePath);
    const dir = path.dirname(fullPath);

    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    fs.writeFileSync(fullPath, content, 'utf-8');
    console.log(green('  +') + ` ${filePath}`);
  }

  // 4. Install dependencies
  console.log();

  if (args.noInstall) {
    console.log(yellow('  Skipping dependency install (--no-install).\n'));
  } else {
    console.log(dim(`  Installing dependencies with ${pm}...\n`));

    try {
      execFileSync(pm, ['install'], {
        cwd: targetDir,
        stdio: 'inherit',
      });
    } catch {
      console.error(red('\n  Error: Failed to install dependencies. The scaffold was created, but installation must succeed unless --no-install is explicitly passed.'));
      console.error(dim('  Rerun with --no-install only for scaffolding-only inspection, or fix package registry/scope access and run install manually in the project.\n'));
      process.exit(1);
    }
  }

  // 5. Print next steps
  console.log();
  console.log(bold(green('  Done! ')) + `Your Vura project is ready.\n`);
  console.log(bold('  Next steps:\n'));
  if (displayPath !== '.') console.log(`    cd ${quoteShellPath(displayPath)}`);
  if (args.noInstall) console.log(`    ${pm} install`);
  console.log(`    ${pm === 'npm' ? 'npm run' : pm} dev\n`);
  console.log(dim('  Docs: https://vura.io'));
  console.log();
}

function isDirectExecution(): boolean {
  const argvEntry = process.argv[1];
  if (!argvEntry) return false;

  try {
    return fs.realpathSync(argvEntry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
