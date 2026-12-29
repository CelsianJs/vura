/**
 * Node built-ins in the server and Worker bundles `vura build` writes.
 *
 * Every list here is fixed rather than read from `node:module`, so a build
 * gives the same output on every Node version it runs on.
 */
import type { PluginBuild } from 'esbuild';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

const escape = (name: string) => name.replace(/[.*+?^$()|[\]\\/{}]/g, '\\$&');

/**
 * The built-ins workerd loads under `nodejs_compat`, without `node:`. Imports
 * of these are left for workerd to provide. Some only throw once called, as
 * `child_process` does. workerd has no `node:sqlite`, `node:sea`, `node:ffi`
 * or `node:test`, so a module importing one stays on the hot server.
 * serverless-functions-workerd.test.ts loads every one of these in workerd.
 */
export const WORKER_NODE_BUILTINS: readonly string[] = [
  'assert', 'assert/strict', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants',
  'crypto', 'dgram', 'diagnostics_channel', 'dns', 'dns/promises', 'domain', 'events', 'fs', 'fs/promises',
  'http', 'http2', 'https', 'inspector', 'inspector/promises', 'module', 'net', 'os', 'path', 'path/posix',
  'path/win32', 'perf_hooks', 'process', 'punycode', 'querystring', 'readline', 'readline/promises', 'repl',
  'stream', 'stream/consumers', 'stream/promises', 'stream/web', 'string_decoder', 'sys', 'timers',
  'timers/promises', 'tls', 'trace_events', 'tty', 'url', 'util', 'util/types', 'v8', 'vm', 'wasi',
  'worker_threads', 'zlib',
];

/**
 * Every Node built-in a bare name reaches, Node 20 to 26: workerd's, then
 * Node's internal ones, which workerd lacks. The ones Node only takes with
 * `node:` (`node:sqlite`, `node:sea`, `node:test`, `node:ffi`) need no entry,
 * since any `node:` specifier is a built-in. esbuild's own list for platform
 * 'node' lacks inspector/promises and readline/promises.
 */
export const NODE_BUILTINS: readonly string[] = [
  ...WORKER_NODE_BUILTINS,
  '_http_agent', '_http_client', '_http_common', '_http_incoming', '_http_outgoing', '_http_server',
  '_stream_duplex', '_stream_passthrough', '_stream_readable', '_stream_transform', '_stream_wrap',
  '_stream_writable', '_tls_common', '_tls_wrap',
];

/** The built-ins esbuild's own list for platform 'node' lacks. */
const MISSING_FROM_ESBUILD = ['inspector/promises', 'readline/promises'];

/**
 * The schema's folder at runtime, by its path from the client's folder, as
 * Prisma has it, and the client's from the project. The project is where the
 * bundle's `dist` lies, `dist` itself when it was moved alone, and in dev the
 * working directory. A folder outside the project counts only while the client
 * is where it was: a project that was moved could meet another app's there.
 */
const SCHEMA_FOLDER = `function __vuraSchemaFolder(client, path) {
  const { existsSync } = require("fs"), { relative, resolve } = require("path");
  const project = resolve(__vuraDirname.replace(/^(.*?)(?:[\\\\/]dist)?[\\\\/]server$|^.*$/, "$1"));
  const folder = resolve(project, client, path);
  return /^\\.\\.|:/.test(relative(project, folder)) && !existsSync(resolve(project, client)) ? __vuraDirname : folder;
}
`;

/**
 * Keeps external, in a Node bundle (platform 'node'), the built-ins esbuild's
 * own list lacks. esbuild keeps every other bare built-in external there by
 * itself. Exact names only: `external: ['punycode']` also matched the npm
 * package tr46 imports as `require('punycode/')`, which then crashed the Node
 * server with "Cannot find module 'punycode/'". So did `string_decoder/` and
 * `process/` (readable-stream).
 *
 * And gives Prisma's client `__dirname` and `__filename`, which version 4 to 6
 * reads as it loads and an ES module has none of. As its runtime loads, and no
 * sooner: other code can take a missing `__dirname` as a sign of an ES module.
 * On `globalThis`, as the generated client is another file, and an esbuild
 * `define` misses the `eval('__dirname')` of Prisma 5. Prisma 7 reads neither
 * name, and its runtime has no library.d.ts beside it.
 *
 * The client also reads the project's `.env`, by a path from its own folder.
 * From the bundle's folder that path ends above the project, at no file or at
 * another app's. So its reader gets the one of the working directory instead.
 * Both paths are then renamed: a runtime written another way finds neither.
 *
 * And it counts a relative path in the database's URL, a SQLite file or a
 * certificate, from the schema's folder, by a path of the same kind. That path
 * now starts at the client's own folder, as it does unbundled. library.mjs, for
 * the generator prisma-client of Prisma 6, needs only this, and the generated
 * class.ts or client.ts has to say where it lies.
 */
export function nodeBuiltinsPlugin() {
  const filter = new RegExp(`^(?:${MISSING_FROM_ESBUILD.map(escape).join('|')})$`);
  return {
    name: 'vura-node-builtins',
    setup(build: PluginBuild) {
      build.onResolve({ filter }, args => ({ path: args.path, external: true }));
      const fromProject = (dir: string) => JSON.stringify(relative(realpathSync(build.initialOptions.absWorkingDir ?? '.'), realpathSync(dir)).split(sep).join('/'));
      build.onLoad({ filter: /[\\/]runtime[\\/](?:library|binary|client)\.m?js$/ }, args => {
        if (!existsSync(join(dirname(args.path), 'library.d.ts'))) return undefined;
        // The runtime lies in the folder of its client, or as deep as that one: `@prisma/client` beside `.prisma/client`.
        const client = fromProject(dirname(dirname(args.path)));
        const runtime = `${SCHEMA_FOLDER}${readFileSync(args.path, 'utf8').replace(/[\w$.]+\.resolve\(([\w$]+)\.dirname,\1\.relativePath\)/, `__vuraSchemaFolder($1.vuraClient??${client.replace(/\$/g, '$$$$')},$1.relativePath)`)}`;
        return { contents: args.path.endsWith('.mjs') ? runtime : `globalThis.__dirname ??= __vuraDirname; globalThis.__filename ??= __vuraFilename; try { process.loadEnvFile(); } catch {} ${runtime.replace(/\(\{rootEnvPath:([\w$]+)/, '({env:$1=".env"').replace(/(root|schema)EnvPath/g, 'no$1')}` };
      });
      build.onLoad({ filter: /[\\/](?:client|class)\.[cm]?ts$/ }, args => {
        const source = readFileSync(args.path, 'utf8');
        if (!source.includes('"relativePath": "')) return undefined;
        const client = fromProject(dirname(args.path).replace(/[\\/]internal$/, ''));
        return { loader: 'ts' as const, contents: source.replace('"relativePath": "', () => `"vuraClient": ${client},\n  "relativePath": "`) };
      });
    },
  };
}

/**
 * Export conditions for a Worker bundle: a package's Workers build first,
 * then esbuild's own `module`, which custom conditions would drop. Without
 * them pg-cloudflare resolved to its empty stub and `new pg.Client()` threw
 * "CloudflareSocket is not a constructor". esbuild adds `import` or `require`
 * for each call itself. The Vura Platform's own Worker bundler uses the same.
 */
export const WORKER_CONDITIONS: readonly string[] = ['workerd', 'worker', 'module'];

/**
 * Package fields a Worker bundle reads for a package without `exports`.
 * Platform 'neutral' reads none, so a package found only through `main`, such
 * as punycode, which tr46 requires as `require('punycode/')`, failed with
 * "Could not resolve". `main` first, as Node and esbuild's own defaults read
 * it: with `module` first, a `require()` of a package with a CommonJS `main`
 * and an ES `module`, such as node-fetch 2, got the ES namespace object
 * instead of the function Node gives.
 */
export const WORKER_MAIN_FIELDS: readonly string[] = ['main', 'module'];

/**
 * The first lines of a Node ESM bundle, giving it a real `require`. esbuild
 * turns a `require()` of an external, a built-in among them, into a call to
 * `require`, which an ES module has none of: a dependency's require('dns')
 * stopped the Node server at boot with "Dynamic require of "dns" is not
 * supported". And the folder and file of the bundle, for nodeBuiltinsPlugin.
 */
export const NODE_REQUIRE_BANNER = [
  'import { createRequire as __vuraCreateRequire } from "node:module";',
  'const require = __vuraCreateRequire(import.meta.url);',
  'const __vuraDirname = import.meta.dirname, __vuraFilename = import.meta.filename;',
].join('\n');

/** An import that can end at a file {@link needsNode} is about. */
const MAY_NEED_NODE = /\.wasm(?:\?module)?$|\/runtime\/(?:library|binary|client)(?:\.m?js)?$/;

/**
 * Whether no Worker bundle can hold `file`. esbuild has no loader for `.wasm`,
 * and it failed the whole `vura build`. The other runtimes of Prisma's client
 * throw as the Worker starts: library and binary, and every .mjs, read their own
 * folder. client.js does not, but the client Prisma 6 generates for it does.
 * By file, not by package name: `@prisma/client/edge`, and a client generated
 * with `--no-engine` for Accelerate, run in a Worker.
 */
function needsNode(file: string, importer: string): boolean {
  const [, name, type] = /[\\/]runtime[\\/](library|binary|client)\.(m?js)$/.exec(file) ?? [];
  if (!name || !existsSync(join(dirname(file), 'index-browser.js'))) return file.endsWith('.wasm');
  return name !== 'client' || type === 'mjs' || readFileSync(importer, 'utf8').includes('config.dirname = __dirname');
}

/** Where a `require()` of something workerd provides goes. */
const PROVIDED_REQUIRE = 'vura-worker-require';
/**
 * Where a built-in workerd lacks goes, when the bundle must still build. A
 * bundle's metafile lists each one it holds as `vura-worker-unavailable:<specifier>`.
 */
export const UNAVAILABLE = 'vura-worker-unavailable';


/**
 * Leaves to workerd what it provides in a Worker bundle with `nodejs_compat`:
 * the built-ins in {@link WORKER_NODE_BUILTINS}, bare or `node:`, and the
 * `cloudflare:` modules (pg-cloudflare imports `cloudflare:sockets`).
 *
 * An `import` stays external, as `node:<name>`. A `require()` cannot: an ES
 * module Worker has no `require`, so esbuild's call to it stopped the Worker
 * at startup with "Dynamic require of "events" is not supported". It loads a
 * small CommonJS module instead, which imports the built-in and exports what
 * Node's `require()` gives: the default export, or the namespace when there
 * is none. pg needs this for require('dns') and require('events').
 *
 * A built-in workerd lacks, or a file that needs Node, fails the bundle with a clear
 * message, for a caller that keeps what cannot bundle on the hot server. With
 * `onUnavailable`, the bundle builds instead and throws that message when the
 * Worker starts, for a caller that cannot leave one module out: build() then
 * finds the module in the metafile and places that route on dedicated
 * compute, so the throw is only a backstop.
 */
export function workerNodeBuiltinsPlugin(options: { onUnavailable?: (specifier: string, importer: string) => void } = {}) {
  const provided = new Set(WORKER_NODE_BUILTINS);
  const filter = new RegExp(`^(?:node:.+|cloudflare:.+|${NODE_BUILTINS.map(escape).join('|')})$`);
  return {
    name: 'vura-worker-node-builtins',
    setup(build: PluginBuild) {
      // Files esbuild drops when nothing uses them, as it drops Prisma's: judged
      // once the bundle is done, by what it holds.
      const droppable = new Map<string, string>();
      const unavailable = (path: string, importer: string, why: string, sideEffects?: boolean) => {
        const text = `${path} is not available in a Worker function: ${why}`;
        if (!options.onUnavailable && sideEffects !== false) return { errors: [{ text }] };
        droppable.set(`${UNAVAILABLE}:${path}`, `${text} (${relative(build.initialOptions.absWorkingDir ?? '', importer).split(sep).join('/')})`);
        options.onUnavailable?.(path, importer);
        return { path, namespace: UNAVAILABLE, pluginData: text, sideEffects };
      };
      if (!options.onUnavailable) {
        build.initialOptions.metafile = true;
        build.onEnd(({ metafile }) => {
          const held = new Set(Object.values(metafile?.outputs ?? {}).flatMap(output => Object.keys(output.inputs)));
          return { errors: [...droppable].filter(([input]) => held.has(input)).map(([, text]) => ({ text })) };
        });
      }
      build.onResolve({ filter }, args => {
        const runtime = args.path.startsWith('cloudflare:');
        const name = args.path.replace(/^node:/, '');
        const path = runtime ? args.path : `node:${name}`;
        if (runtime || provided.has(name)) {
          return args.kind === 'require-call' ? { path, namespace: PROVIDED_REQUIRE } : { path, external: true };
        }
        return unavailable(path, args.importer, 'workerd does not provide it under nodejs_compat');
      });
      build.onResolve({ filter: MAY_NEED_NODE }, async ({ path, pluginData, ...from }) => {
        if (pluginData === MAY_NEED_NODE) return undefined;
        const { path: file, sideEffects } = await build.resolve(path, { ...from, pluginData: MAY_NEED_NODE });
        return needsNode(file, from.importer) ? unavailable(path, from.importer, 'it needs Node', sideEffects) : undefined;
      });
      build.onLoad({ filter: /.*/, namespace: PROVIDED_REQUIRE }, args => ({
        loader: 'js',
        contents: `import * as builtin from ${JSON.stringify(args.path)};\nmodule.exports = 'default' in builtin ? builtin.default : builtin;\n`,
      }));
      build.onLoad({ filter: /.*/, namespace: UNAVAILABLE }, args => ({
        loader: 'js',
        contents: `module.exports = (() => { throw new Error(${JSON.stringify(`${args.pluginData as string}.`)}); })();\n`,
      }));
    },
  };
}
