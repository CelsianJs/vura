/**
 * Build-side support for server actions.
 *
 * Two things live here, and they are shared by `vura build` and `vura dev` so
 * the two cannot drift: the browser stub source, and the esbuild plugin that
 * puts it in the place of an action file.
 *
 * The plugin is the security boundary. It answers `onLoad` for every file under
 * `src/actions/`, which means none of the file enters a browser bundle — the
 * module's imports are not followed and its constants are not inlined. The stub
 * is written from the names of its exports alone. Filtering the file's
 * *contents* after the fact would be a weaker guarantee.
 *
 * It decides when a file is loaded rather than when an import is resolved,
 * because only esbuild knows which file an import means. tsconfig `paths`,
 * package.json `imports`, workspace packages, links and pattern imports each
 * have rules of their own, and a copy of those rules here is one more thing to
 * get wrong. At load they have all been applied, and what is left is a question
 * about a file.
 */

import type { ActionModule } from '@celsian/vura-contract';
import type { BuildFailure, Metafile, PartialMessage, PluginBuild } from 'esbuild';
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ACTIONS_DIR } from './actions-scan.js';
import { scanActions } from './manifest.js';

/**
 * Where a file really is on disk, or the path unchanged when nothing is there.
 *
 * Paths are only comparable in this form, because one file answers to many. A
 * symlink makes a second one: on macOS `/tmp` is a symlink to `/private/tmp`,
 * and a pnpm workspace, a symlinked home directory or a Docker bind mount all
 * do the same thing. So does another letter case on macOS and Windows, which
 * `realpathSync` keeps as typed and `realpathSync.native` corrects.
 */
function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/**
 * Every file under `src/actions/`, as a map from its real path to its path in
 * the project. Links are followed, also those to a folder, which `scanActions`
 * leaves out.
 */
export function actionFiles(projectRoot: string): Map<string, string> {
  const files = new Map<string, string>();
  const root = realPath(join(projectRoot, ACTIONS_DIR));
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) return files;

  // Directories not to enter again. Those above count from the start: a link
  // that leads back up would make server code of the whole project.
  const entered = new Set<string>();
  for (let dir = dirname(root); !entered.has(dir); dir = dirname(dir)) entered.add(dir);

  const walk = (dir: string, projectDir: string): void => {
    if (entered.has(dir)) return;
    entered.add(dir);
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules') continue;
      const path = join(dir, name);
      const real = realPath(path);
      // Still a link when it leads nowhere, or to itself.
      const entry = lstatSync(real, { throwIfNoEntry: false });
      if (entry?.isDirectory()) walk(real, join(projectDir, name));
      // A file keeps its own name over a link to it.
      else if (entry?.isFile() && (real === path || !files.has(real))) files.set(real, join(projectDir, name));
    }
  };
  walk(root, ACTIONS_DIR);
  return files;
}

/**
 * The registered actions by the real path of their file. A file that is also
 * linked into the folder keeps its own name.
 */
async function registeredActions(projectRoot: string): Promise<Map<string, ActionModule>> {
  const actions = new Map<string, ActionModule>();
  for (const action of await scanActions(projectRoot)) {
    const path = join(realPath(projectRoot), action.filePath);
    const real = realPath(path);
    if (real === path || !actions.has(real)) actions.set(real, action);
  }
  return actions;
}

const OTHER_ACTIONS_DIR = /^(.*)[\\/]src[\\/]actions[\\/]/;

/**
 * The name of a file in an actions folder by its real path, or undefined for
 * any other file.
 *
 * Every Vura app has such a folder. In a monorepo a page can reach that of
 * another one, whose actions this one's server does not have.
 */
function actionsFolderPath(projectRoot: string, path: string): string | undefined {
  const folder = realPath(join(projectRoot, ACTIONS_DIR));
  if (path.startsWith(folder + sep)) return ACTIONS_DIR + path.slice(folder.length);
  const root = OTHER_ACTIONS_DIR.exec(path)?.[1];
  return root !== undefined && isVuraApp(root) ? relative(realPath(projectRoot), path) : undefined;
}

/** A package that has Vura only as a peer is made for an app, and is none itself. */
function isVuraApp(packageRoot: string): boolean {
  try {
    const { dependencies, devDependencies } = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
    return Object.keys({ ...dependencies, ...devDependencies }).some((name) => name.startsWith('@celsian/vura-'));
  } catch {
    return false;
  }
}

// ─── The browser stub ───

/** Virtual namespace holding the shared client transport. */
export const ACTION_RUNTIME_NAMESPACE = 'vura-action-runtime';

/** The endpoint both halves agree on. */
export const ACTION_ENDPOINT = '/__vura/action';

/**
 * The shared client transport, emitted once per browser bundle.
 *
 * Fetches a CSRF token lazily and caches it, because a static page is
 * prerendered at build time and cannot carry a per-session token in its HTML.
 * One extra round trip before the first action call, none after. A 403 retries
 * exactly once with a fresh token, which covers a restarted server or a cleared
 * cookie without turning a genuine rejection into a loop.
 */
export function actionRuntimeSource(): string {
  return `
const ENDPOINT = ${JSON.stringify(ACTION_ENDPOINT)};

let _token = null;
let _inflight = null;

function _fetchToken() {
  if (_inflight) return _inflight;
  _inflight = fetch(ENDPOINT, {
    method: 'GET',
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
  })
    .then(res => {
      if (!res.ok) throw new Error('[vura] could not obtain an action token (' + res.status + ')');
      return res.json();
    })
    .then(data => {
      _token = data.token;
      _inflight = null;
      return _token;
    })
    .catch(err => {
      _inflight = null;
      throw err;
    });
  return _inflight;
}

function _token_or_fetch() {
  return _token ? Promise.resolve(_token) : _fetchToken();
}

function _post(id, args, token) {
  return fetch(ENDPOINT, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      'x-vura-action': id,
      'x-vura-csrf': token,
    },
    body: JSON.stringify({ args }),
  });
}

export async function callAction(id, args) {
  let token = await _token_or_fetch();
  let res = await _post(id, args, token);

  if (res.status === 403) {
    // The cookie may have been cleared or the server restarted. One retry with
    // a freshly issued token; a second 403 is a real rejection.
    _token = null;
    token = await _fetchToken();
    res = await _post(id, args, token);
  }

  const payload = await res.json().catch(() => null);

  if (!res.ok) {
    const message = (payload && (payload.error || payload.message)) || 'Action failed';
    const error = new Error('[vura] ' + id + ': ' + message);
    error.status = res.status;
    if (payload && payload.code) error.code = payload.code;
    throw error;
  }

  return payload ? payload.result : undefined;
}
`;
}

/** The names an export can have and a function in a module cannot. */
const RESERVED =
  /^(?:arguments|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|eval|export|extends|false|finally|for|function|if|implements|import|in|instanceof|interface|let|new|null|package|private|protected|public|return|static|super|switch|this|throw|true|try|typeof|var|void|while|with|yield)$/;

/**
 * One stub module: the same export names as the real action file, each a thin
 * wrapper that names its id.
 *
 * A default export is not supported. An action is addressed by name on the
 * wire, and `default` is a name the author did not choose — requiring a named
 * export keeps the ids in the network tab readable and stable under renames of
 * the importing file.
 */
export function generateActionStub(moduleId: string, exportNames: string[]): string {
  // Without any export, a name the stub does not have is only a warning to
  // esbuild, and `undefined` on the page.
  const lines = [`import { callAction } from '${ACTION_RUNTIME_NAMESPACE}:runtime';`, 'export {};', ''];
  for (const name of exportNames) {
    const id = `${moduleId}#${name}`;
    // export { remove as delete }
    const reserved = RESERVED.test(name);
    lines.push(
      reserved ? `export { _${name} as ${name} };\nfunction _${name}(...args) {` : `export function ${name}(...args) {`,
      `  return callAction(${JSON.stringify(id)}, args);`,
      `}`,
      '',
    );
  }
  return lines.join('\n');
}

// ─── The plugin ───

/**
 * Namespace with a module for each export that stays on the server. A stub
 * passes them on, and esbuild drops the ones no browser code uses.
 */
const SERVER_ONLY_NAMESPACE = 'vura-server-only';

export interface ActionsStubPluginOptions {
  /** Project root. `src/actions` is resolved beneath it. */
  projectRoot: string;
}

/**
 * esbuild plugin: give a browser bundle a generated fetch stub in place of
 * every file under `src/actions/`.
 *
 * Install this on client and hybrid page bundles only. A server bundle must
 * import the real module — that is the whole point of the split.
 */
export function vuraActionsStubPlugin({ projectRoot }: ActionsStubPluginOptions) {
  return {
    name: 'vura-actions-stub',
    setup(build: PluginBuild) {
      // Read again for each build: `vura dev` keeps the plugin across edits.
      let actions = new Map<string, ActionModule>();
      const read = new Map<string, Promise<ModuleExports | undefined>>();
      build.onStart(async () => {
        actions = await registeredActions(projectRoot);
        read.clear();
      });
      const exportsOf = (path: string) => {
        if (!read.has(path)) read.set(path, readExports(build, path));
        return read.get(path)!;
      };

      /** The name of a file in an actions folder, or undefined for any other. */
      const serverFile = (path: string): string | undefined => {
        const real = realPath(path);
        return actions.get(real)?.filePath ?? actionsFolderPath(projectRoot, real);
      };

      // The shared transport, one copy per bundle.
      build.onResolve(
        { filter: new RegExp(`^${ACTION_RUNTIME_NAMESPACE}:runtime$`) },
        () => ({ path: 'runtime', namespace: ACTION_RUNTIME_NAMESPACE }),
      );
      build.onLoad(
        { filter: /.*/, namespace: ACTION_RUNTIME_NAMESPACE },
        () => ({ contents: actionRuntimeSource(), loader: 'js' }),
      );

      build.onResolve(
        { filter: new RegExp(`^${SERVER_ONLY_NAMESPACE}:`) },
        ({ path }) => ({ path: path.slice(SERVER_ONLY_NAMESPACE.length + 1), namespace: SERVER_ONLY_NAMESPACE }),
      );
      build.onLoad({ filter: /.*/, namespace: SERVER_ONLY_NAMESPACE }, ({ path }) => {
        const name = path.slice(path.lastIndexOf('#') + 1);
        return {
          // A CommonJS module has every name one asks it for.
          contents: name ? `function stop() { throw Error(); }\nexport { stop as ${name} };` : 'module.exports = null;',
          loader: 'js',
        };
      });

      // Answering here means that nothing of the real file is in this bundle.
      build.onLoad({ filter: /.*/, namespace: 'file' }, async ({ path }) => {
        const file = serverFile(path);
        if (file === undefined) return null;
        const action = actions.get(realPath(path));
        const lines = [generateActionStub(action?.moduleId ?? '', action?.exports ?? [])];
        const withheld = (name: string) => JSON.stringify(`${SERVER_ONLY_NAMESPACE}:${file}#${name}`);
        let values: Map<string, Value> | undefined;
        try {
          values = await valuesOf(path, exportsOf);
        } catch (error) {
          // What esbuild cannot read, it reports with the line. Without an
          // error in the answer, it would go on and load the real file.
          if (!(error as BuildFailure).errors?.length) throw error;
          return { errors: (error as BuildFailure).errors };
        }
        if (!values) lines.push(`export * from ${withheld('')};`);
        for (const [name, { file: source, name: original }] of values ?? []) {
          if (action?.exports.includes(name)) continue;
          if (source === path || serverFile(source) === undefined) {
            lines.push(`export { ${name} } from ${withheld(name)};`);
            continue;
          }
          // Another file of these folders passes for itself: it is a stub as well. An action goes by its
          // name in the folder, because a file that is linked there is server code by that name alone.
          const other = actions.get(realPath(source));
          const from = JSON.stringify(other ? join(projectRoot, other.filePath) : source);
          lines.push(original === '*' ? `export * as ${name} from ${from};` : `export { ${original} as ${name} } from ${from};`);
        }
        return { contents: lines.join('\n'), loader: 'js', resolveDir: dirname(path) };
      });

      // esbuild lists every file it read, and what each output holds of it.
      build.initialOptions.metafile = true;
      // It takes the folder it was loaded in for this, which need not be the current one.
      build.initialOptions.absWorkingDir ??= process.cwd();
      build.onEnd(async ({ metafile }) => {
        if (!metafile) return;
        const errors = [...serverOnlyUses(metafile), ...(await bundledActions(build, metafile, projectRoot, actions))];
        // The build cache and `vura dev` go by these lists. An ordinary file
        // that an action file passes names on from is read for its stub only.
        for (const path of read.keys()) {
          const input = relative(build.initialOptions.absWorkingDir!, path).split(sep).join('/');
          if (metafile.inputs[input]) continue;
          metafile.inputs[input] = { bytes: 0, imports: [] };
          for (const { inputs } of Object.values(metafile.outputs)) inputs[input] = { bytesInOutput: 0 };
        }
        return { errors };
      });
    },
  };
}

// ─── What a module exports ───

/** The file that makes a value, and its name there: `*` for all that the file exports. */
interface Value {
  file: string;
  name: string;
}

interface ModuleExports {
  /** Every name in the module's own code, with its source when the module only passes it on. */
  names: Map<string, Value | undefined>;
  /** The files passed on whole. */
  files: string[];
}

/**
 * Every value a module exports, by name, wherever it is made. Undefined when
 * that is not known before the module runs.
 *
 * A name that its source does not have is left out. It is a type, which a file
 * can pass on without saying so, or a mistake, and then esbuild stops at the
 * import that uses it.
 */
async function valuesOf(
  path: string,
  exportsOf: (path: string) => Promise<ModuleExports | undefined>,
  known = new Map<string, Map<string, Value>>(),
): Promise<Map<string, Value> | undefined> {
  if (known.has(path)) return known.get(path);
  const exports = await exportsOf(path);
  if (!exports) return undefined;
  const values = new Map<string, Value>();
  // Known before its sources are read, because two files can pass on each other.
  known.set(path, values);
  for (const [name, source] of exports.names) if (!source) values.set(name, { file: path, name });
  // A package or a Node built-in that stays an import has no path.
  const read = async (file: string) => (isAbsolute(file) ? valuesOf(file, exportsOf, known).catch(() => undefined) : undefined);
  for (const [name, source] of exports.names) {
    if (!source) continue;
    const made = source.name === '*' ? undefined : await read(source.file);
    const value = made ? made.get(source.name) : source;
    if (value) values.set(name, value);
  }
  for (const file of exports.files) {
    for (const [name, value] of (await read(file)) ?? []) if (name !== 'default' && !values.has(name)) values.set(name, value);
  }
  return values;
}

/** A name in a list of imports or exports, with its other name after `as`. */
const LISTED_NAME = /("[^"]*"|[^\s{},]+)(?: as ("[^"]*"|[^\s{},]+))?/g;

/**
 * The exports of one module as esbuild reads them. Undefined for CommonJS, and
 * for a module that only does something.
 *
 * With every import external, esbuild has one form for all of this: imports on
 * top, `export * from` lines, and one list of names at the end. Types are gone.
 */
async function readExports(build: PluginBuild, path: string): Promise<ModuleExports | undefined> {
  const { outputFiles } = await build.esbuild.build({
    entryPoints: [path],
    bundle: true,
    external: ['*'],
    format: 'esm',
    charset: 'utf8',
    legalComments: 'none',
    loader: build.initialOptions.loader,
    absWorkingDir: build.initialOptions.absWorkingDir,
    outdir: dirname(path),
    write: false,
    logLevel: 'silent',
  });
  const code = outputFiles[0]!.text;
  const fileOf = async (specifier: string) => {
    const options = { kind: 'import-statement', importer: path, resolveDir: dirname(path) } as const;
    const { path: file, namespace } = await build.resolve(JSON.parse(specifier), options);
    return namespace === 'file' ? file : '';
  };

  const imports = new Map<string, { name: string; from: string }>();
  for (const [, clause, from] of code.matchAll(/^import ([^;]*?) from (".*?")/gm)) {
    const names = clause!.replace(/^[^{*,]+/, 'default as $&');
    for (const [, name, local = name] of names.matchAll(LISTED_NAME)) imports.set(local!, { name: name!, from: from! });
  }
  const names = new Map<string, Value | undefined>();
  const list = [...code.matchAll(/^export (\{[^}]*\})/gm)].at(-1)?.[1] ?? '';
  for (const [, local, name = local] of list.matchAll(LISTED_NAME)) {
    const source = imports.get(local!);
    names.set(name!, source && { file: await fileOf(source.from), name: source.name });
  }
  const files: string[] = [];
  for (const [, from] of code.matchAll(/^export \* from (".*?")/gm)) files.push(await fileOf(from!));

  // An import, a comment, a hashbang and a directive do nothing of their own.
  if (names.size === 0 && files.length === 0 && code.replace(/^(?:import |\/\/|#!|"use ).*$/gm, '').trim() !== '') return undefined;
  return { names, files };
}

// ─── The checks after bundling ───

/** Each page of a build: its output, its entry, and its file. What another output loads is part of that one's page. */
function pagesOf({ inputs, outputs }: Metafile) {
  const loaded = new Set(Object.values(outputs).flatMap(({ imports }) => imports.map(({ path }) => path)));
  return Object.entries(outputs).flatMap(([output, { entryPoint: entry }]) => {
    if (!entry || loaded.has(output)) return [];
    // A generated entry (generateClientPageEntry) imports its page first.
    return { output, entry, page: entry.includes('__vura-client-entry__.js') ? inputs[entry]!.imports[0]!.path : entry };
  });
}

/** `start` and all that its imports lead to. */
function reachedFrom(start: string, modules: Metafile['inputs'] | Metafile['outputs']): Set<string> {
  const reached = new Set([start]);
  for (const path of reached) for (const imported of modules[path]?.imports ?? []) reached.add(imported.path);
  return reached;
}

const SERVER_ONLY_INPUT = new RegExp(`^${SERVER_ONLY_NAMESPACE}:(.*)#(.*)$`);

/**
 * An error for each page that uses what stays on the server.
 *
 * It goes by the outputs, which list a module only when browser code uses it.
 * What a page needs in its `loader` alone is no error.
 */
function serverOnlyUses(metafile: Metafile): PartialMessage[] {
  return pagesOf(metafile).flatMap(({ output, page }) => {
    const uses = new Map<string, string[]>();
    for (const path of reachedFrom(output, metafile.outputs)) {
      for (const input of Object.keys(metafile.outputs[path]?.inputs ?? {})) {
        const [, file, name] = input.match(SERVER_ONLY_INPUT) ?? [];
        if (file !== undefined) uses.set(file, [...(uses.get(file) ?? []), name!]);
      }
    }
    return [...uses].map(([file, names]) => serverOnly(page, names[0] ? `${names.join(', ')} from ${file}` : file));
  });
}

function serverOnly(page: string, what: string): PartialMessage {
  return {
    text:
      `[vura] The browser code of ${page} uses ${what}. Files in src/actions/ stay on the server, and a page gets only ` +
      'the server actions of its own app. Move anything else that the browser needs to a file outside src/actions/ and import ' +
      'it from there. An action is a function, async or not, written as "export function name() {}" or "export const name = () => {}", ' +
      'or written so without "export" and listed in "export { name }". Its name has only ASCII letters, digits, "_" and "$". ' +
      'Its file ends in .ts, .tsx, .js or .mjs and is in no folder that is a link or starts with "_". ' +
      'An import(), a require() and a namespace passed around use every export of a file.',
  };
}

/**
 * What tells one file from another under any name. The plugin goes by real
 * path, and a hard link has one of its own. So has a workspace package under
 * Yarn Plug'n'Play, where a virtual path stays virtual.
 */
function fileId(path: string): string {
  // As a bigint, because a Windows file number does not fit a double.
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  // Not every network drive numbers its files.
  return stat?.ino ? `${stat.dev}:${stat.ino}` : realPath(path);
}

interface Import {
  importer: string;
  specifier: string;
}

/**
 * The imports esbuild recorded for `input`. There are none for a pattern
 * import, which it lists by its pattern and not by the files it matched.
 */
function importsOf({ inputs }: Metafile, input: string): Import[] {
  return Object.entries(inputs).flatMap(([importer, { imports }]) =>
    imports.filter(({ path }) => path === input).map(({ original }) => ({ importer, specifier: original ?? input })));
}

/** The page whose bundle holds an import. */
function pageWith(metafile: Metafile, { importer }: Import): string {
  return pagesOf(metafile).find(({ entry }) => reachedFrom(entry, metafile.inputs).has(importer))?.page ?? importer;
}

/**
 * Whether an import names its file by a path through `folder`. esbuild has
 * followed every link by now, so it resolves the import once more without.
 */
async function goesThrough({ esbuild, initialOptions }: PluginBuild, folder: string, use: Import): Promise<boolean> {
  let path = '';
  await esbuild.build({
    ...initialOptions,
    entryPoints: undefined,
    stdin: {
      contents: `import ${JSON.stringify(use.specifier)};`,
      resolveDir: dirname(resolve(initialOptions.absWorkingDir!, use.importer)),
    },
    preserveSymlinks: true,
    plugins: [{
      name: 'vura-import-path',
      setup({ onLoad }) {
        onLoad({ filter: /.*/ }, (args) => {
          path = args.path;
          return { contents: '' };
        });
      },
    }],
    write: false,
    logLevel: 'silent',
  });
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
    if (realPath(dir) === folder) return true;
  }
  return false;
}

/**
 * An error for each action file that was bundled as itself and not as a stub.
 *
 * Every input counts, not only those an output lists: the values of an enum are
 * copied into the module that uses them, and the output then names that module
 * alone.
 */
async function bundledActions(
  build: PluginBuild,
  metafile: Metafile,
  projectRoot: string,
  actions: ReadonlyMap<string, ActionModule>,
): Promise<PartialMessage[]> {
  const folder = realPath(join(projectRoot, ACTIONS_DIR));
  const files = actionFiles(projectRoot);
  const ids = new Map([...files].map(([path, name]) => [fileId(path), name]));
  // npm, Yarn and Bun can install a `file:` dependency as a copy, and nothing
  // but its contents tells that it came from src/actions/.
  const sources = [...actions].map(([path, { filePath }]) => ({ name: filePath, source: readFileSync(path) }));
  const fileAt = (input: string) => {
    const path = resolve(build.initialOptions.absWorkingDir!, input);
    const size = statSync(path, { throwIfNoEntry: false })?.size;
    const name =
      ids.get(fileId(path)) ??
      sources.find(({ source }) => source.length === size && source.equals(readFileSync(path)))?.name;
    return name === undefined ? undefined : { name, path: realPath(path) };
  };

  const errors: PartialMessage[] = [];
  for (const [input, { imports }] of Object.entries(metafile.inputs)) {
    // A `?query` or `#hash` on the import stays on the name esbuild lists.
    const file = fileAt(input) ?? (/[?#]/.test(input) ? fileAt(input.replace(/[?#].*$/, '')) : undefined);
    if (file === undefined) continue;
    const isStub = imports.some(({ path }) => path === `${ACTION_RUNTIME_NAMESPACE}:runtime`);
    const uses = importsOf(metafile, input);

    if (files.has(file.path) && !file.path.startsWith(folder + sep)) {
      // A link gives a file a second name. By its name in the folder it is
      // server code, by the other one an ordinary file, and esbuild has one
      // module for both.
      const through = await Promise.all(uses.map((use) => goesThrough(build, folder, use)));
      const wrong = uses.find((_use, index) => through[index] !== isStub);
      if (wrong && isStub) {
        errors.push({
          text:
            `[vura] ${wrong.importer} imports ${input} as ${JSON.stringify(wrong.specifier)}, but ${file.name} is a link to it, ` +
            'which makes it server code. Import the action from src/actions/, so the page gets a fetch stub in its place, or remove the link.',
        });
      } else if (wrong || (uses.length === 0 && !isStub)) {
        errors.push(serverOnly(wrong ? pageWith(metafile, wrong) : 'a page', file.name));
      }
    } else if (!isStub) {
      const [use] = uses;
      errors.push({
        text:
          `[vura] ${file.name} is server code, but its source is in the browser bundle` +
          (use ? ` of ${pageWith(metafile, use)}: ${use.importer} imports it as ${JSON.stringify(use.specifier)}` : '') +
          '. Import the action by its relative path, so the page gets a fetch stub in its place.',
      });
    }
  }
  return errors;
}
