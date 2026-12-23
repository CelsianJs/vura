/**
 * Every way an import can take to a file under `src/actions/`, one small
 * project each, through the bundlers `vura build` and `vura dev` use.
 *
 * The text of an import says little about the file it means: a tsconfig alias,
 * a package.json map and a symlink all name the folder without naming it. So
 * each test asks about the result. No file a visitor can download holds the
 * text that only the action's source has, compressed copies included, and a
 * click on the page calls the id the server registered.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { Window } from 'happy-dom';
import { buildManifest } from '@celsian/vura-core';
import { buildCommand } from '../src/commands/build.js';
import { createDevBundler } from '../src/commands/dev-bundles.js';

const WHAT_FRAMEWORK = fileURLToPath(new URL('../node_modules/what-framework', import.meta.url));
const CART = 'src/pages/cart.tsx';
const ORDER = 'src/actions/order.ts';

const SERVER_ONLY = 'text-that-only-the-action-source-has';
const action = (name = 'order') => `
const prefix = '${SERVER_ONLY}';
export async function ${name}(item: string) { return prefix + item; }
`;

/** A page with one button, whose click runs `call`. */
const page = (imports: string, call = `order('tea')`, mode = 'hybrid') => `
${imports}
export const page = { mode: '${mode}', title: 'Cart' };
export default function Cart() { return <button onClick={() => { void ${call}; }}>Order</button>; }
`;

const packageJson = (fields: object = {}) => JSON.stringify({ name: 'shop', type: 'module', ...fields });
const tsconfig = (compilerOptions: object) => ({ 'tsconfig.json': JSON.stringify({ compilerOptions }) });
const PATHS = tsconfig({ paths: { '@/*': ['./src/*'] } });
const barrel = (index: string) => ({ ...PATHS, 'src/actions/index.ts': index });
const SPLITTING = { 'vura.config.js': 'export default { build: { splitting: true } };' };

interface App {
  files: Record<string, string>;
  /** Symlinks, each with what it points at. A project path that exists moves there first. */
  symlinks?: Record<string, string>;
  /** The id a click has to call. */
  id?: string;
}

const WAYS: Record<string, App> = {
  'a relative path': { files: { [CART]: page(`import { order } from '../actions/order';`) } },
  'tsconfig paths': { files: { ...PATHS, [CART]: page(`import { order } from '@/actions/order';`) } },
  'tsconfig paths to one file': {
    files: { ...tsconfig({ paths: { orders: ['./src/actions/order.ts'] } }), [CART]: page(`import { order } from 'orders';`) },
  },
  'tsconfig baseUrl': { files: { ...tsconfig({ baseUrl: './src' }), [CART]: page(`import { order } from 'actions/order';`) } },
  'package.json imports': {
    files: {
      'package.json': packageJson({ imports: { '#actions/*': './src/actions/*.ts' } }),
      [CART]: page(`import { order } from '#actions/order';`),
    },
  },
  'package.json exports, by its own name': {
    files: {
      'package.json': packageJson({ exports: { './order': './src/actions/order.ts' } }),
      [CART]: page(`import { order } from 'shop/order';`),
    },
  },
  'package.json browser': {
    files: {
      'package.json': packageJson({ browser: { './src/lib/order.ts': './src/actions/order.ts' } }),
      'src/lib/order.ts': `export async function order() {}`,
      [CART]: page(`import { order } from '../lib/order';`),
    },
  },
  'a workspace package that is the folder': {
    files: { 'src/actions/package.json': '{"name":"@shop/actions"}', [CART]: page(`import { order } from '@shop/actions/order.ts';`) },
    symlinks: { 'node_modules/@shop/actions': 'src/actions' },
  },
  'a package that leads there': {
    files: {
      'node_modules/orders/package.json': '{"name":"orders","main":"../../src/actions/order.ts"}',
      [CART]: page(`import { order } from 'orders';`),
    },
  },
  'a symlink to the folder': {
    files: { [CART]: page(`import { order } from '../server/order';`) },
    symlinks: { 'src/server': 'src/actions' },
  },
  'a symlink to the file': {
    files: { [CART]: page(`import { order } from '../lib/order';`) },
    symlinks: { 'src/lib/order.ts': ORDER },
  },
  'an actions folder that is a symlink': {
    files: { [CART]: page(`import { order } from '../actions/order';`) },
    symlinks: { 'src/actions': 'shared/actions' },
  },
  'an action file that is a symlink': {
    files: { [CART]: page(`import { order } from '../actions/order';`) },
    symlinks: { [ORDER]: 'shared/order.ts' },
  },
  'a file outside that re-exports it': {
    files: {
      ...PATHS,
      'src/lib/api.ts': `export { order } from '@/actions/order';`,
      [CART]: page(`import { order } from '../lib/api';`),
    },
  },
  'a file outside that re-exports everything': {
    files: { ...PATHS, 'src/lib/api.ts': `export * from '@/actions/order';`, [CART]: page(`import { order } from '../lib/api';`) },
  },
  'export from': {
    files: { ...PATHS, [CART]: page(`export { order } from '@/actions/order';\nimport { order } from '@/actions/order';`) },
  },
  'import()': { files: { ...PATHS, [CART]: page('', `import('@/actions/order').then((m) => m.order('tea'))`) } },
  'import() of a pattern': {
    files: { [CART]: page('const load = (name) => import(`../actions/${name}.ts`);', `load('order').then((m) => m.order('tea'))`) },
  },
  'require()': { files: { ...PATHS, [CART]: page('', `require('@/actions/order').order('tea')`) } },
  'require() of a pattern': {
    files: { [CART]: page(`const load = (name) => require('../actions/' + name + '.ts');`, `load('order').order('tea')`) },
  },
  'a layout': {
    files: {
      ...PATHS,
      'src/pages/_layout.tsx': `
import { order } from '@/actions/order';
export default function Layout({ children }) { return <div><button onClick={() => { void order('tea'); }}>Order</button>{children}</div>; }
`,
      [CART]: page('', '0'),
    },
  },
  'a client page': { files: { ...PATHS, [CART]: page(`import { order } from '@/actions/order';`, undefined, 'client') } },
  'a query after the path': { files: { ...PATHS, [CART]: page(`import { order } from '@/actions/order.ts?v=1';`) } },
  'the index file of the folder': {
    files: { ...PATHS, 'src/actions/index.ts': action(), [CART]: page(`import { order } from '@/actions';`) },
    id: 'index#order',
  },
  'an index file that re-exports everything': {
    files: { ...barrel(`export * from './order';`), [CART]: page(`import { order } from '@/actions';`) },
  },
  'an index file that re-exports it by another name': {
    files: { ...barrel(`export { order as place } from './order';`), [CART]: page(`import { place } from '@/actions';`, `place('tea')`) },
  },
  'an index file that re-exports it in a namespace': {
    files: { ...barrel(`export * as orders from './order';`), [CART]: page(`import { orders } from '@/actions';`, `orders.order('tea')`) },
  },
  'an index file over another one': {
    files: { ...barrel(`export * from './shop';`), 'src/actions/shop/index.ts': `export * from '../order';`, [CART]: page(`import { order } from '@/actions';`) },
  },
  'import() of an index file': {
    files: { ...barrel(`export * from './order';`), [CART]: page('', `import('@/actions').then((m) => m.order('tea'))`) },
  },
  'require() of an index file': {
    files: { ...barrel(`export * from './order';`), [CART]: page('', `require('@/actions').order('tea')`) },
  },
};
// macOS and Windows open a file whatever the case of the letters.
if (existsSync(fileURLToPath(import.meta.url).toUpperCase())) {
  WAYS['another letter case'] = { files: { [CART]: page(`import { order } from '../Actions/Order.ts';`) } };
}

/** What a page cannot have, each with the end of the first sentence of the error. */
const REFUSED: Record<string, App & { error: string }> = {
  'a constant beside an action': {
    files: { [ORDER]: `${action()}export const MAX = 5;\n`, [CART]: page(`import { MAX, order } from '../actions/order';`, 'order(MAX)') },
    error: 'uses MAX from src/actions/order.ts.',
  },
  'a helper in a private folder': {
    files: {
      'src/actions/_shared/price.ts': `export const fmt = (n: number) => n + ' euros';`,
      [CART]: page(`import { order } from '../actions/order';\nimport { fmt } from '../actions/_shared/price';`, 'order(fmt(2))'),
    },
    error: 'uses fmt from src/actions/_shared/price.ts.',
  },
  'a file the server does not register': {
    files: { 'src/actions/pay.mts': action('pay'), [CART]: page(`import { pay } from '../actions/pay.mjs';`, `pay('tea')`) },
    error: 'uses pay from src/actions/pay.mts.',
  },
  'a file in a linked folder': {
    files: { 'src/actions/team/ban.ts': action('ban'), [CART]: page(`import { ban } from '../actions/team/ban';`, `ban('tea')`) },
    symlinks: { 'src/actions/team': 'shared/team' },
    error: 'uses src/actions/team/ban.ts.',
  },
  'an action of another app': {
    files: {
      'admin/package.json': packageJson({ dependencies: { '@celsian/vura-core': '*' } }),
      'admin/src/actions/ban.ts': action('ban'),
      [CART]: page(`import { ban } from '../../admin/src/actions/ban';`, `ban('tea')`),
    },
    error: 'uses ban from admin/src/actions/ban.ts.',
  },
};

const tempRoots = new Set<string>();

afterEach(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
    tempRoots.delete(root);
  }
});

function writeApp({ files, symlinks = {} }: App): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vura-cli-action-imports-')));
  tempRoots.add(root);
  const at = (path: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    return join(root, path);
  };
  for (const [file, content] of Object.entries({ 'package.json': packageJson(), [ORDER]: action(), ...files })) {
    writeFileSync(at(file), content);
  }
  symlinkSync(WHAT_FRAMEWORK, at('node_modules/what-framework'), 'junction');
  for (const [link, target] of Object.entries(symlinks)) {
    if (existsSync(join(root, link))) renameSync(join(root, link), at(target));
    symlinkSync(relative(dirname(at(link)), join(root, target)), join(root, link));
  }
  return root;
}

async function build(root: string): Promise<void> {
  const cwd = process.cwd();
  process.chdir(root);
  const log = console.log;
  console.log = () => {};
  try {
    await buildCommand([]);
  } finally {
    console.log = log;
    process.chdir(cwd);
  }
}

/** The text of every file a visitor can download, compressed copies unpacked. */
function downloads(root: string): Map<string, string> {
  const dir = join(root, 'dist/static');
  const texts = new Map<string, string>();
  for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    if (statSync(join(dir, file)).isDirectory()) continue;
    const bytes = readFileSync(join(dir, file));
    const unpacked = file.endsWith('.br') ? brotliDecompressSync(bytes) : file.endsWith('.gz') ? gunzipSync(bytes) : bytes;
    texts.set(file, unpacked.toString('utf8'));
  }
  return texts;
}

/** Load the built page in a browser, click its button and return the action ids it calls. */
async function idsCalledByClick(files: Map<string, string>): Promise<string[]> {
  const html = files.get(join('cart', 'index.html'))!;
  const script = html.match(/src="\/(_then\/pages\/cart\.[^"]+\.js)"/)![1]!;
  const ids: string[] = [];
  const window = new Window({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  window.fetch = (async (_url: string, init: { headers: Record<string, string> }) => {
    const id = init.headers['x-vura-action'];
    if (id) ids.push(id);
    return { ok: true, status: 200, json: async () => ({ token: 'token' }) };
  }) as unknown as typeof window.fetch;
  try {
    window.document.body.innerHTML = html.match(/<body[^>]*>([\s\S]*)<\/body>/)![1]!.replace(/<script[^>]*><\/script>/g, '');
    const module = window.document.createElement('script');
    module.type = 'module';
    module.textContent = files.get(join(script))!;
    window.document.body.appendChild(module);
    await window.happyDOM.waitUntilComplete();
    (window.document.querySelector('button') as unknown as { click(): void }).click();
    await window.happyDOM.waitUntilComplete();
  } finally {
    await window.happyDOM.close();
  }
  return ids;
}

const holding = (files: Map<string, string>, text: string) => [...files.keys()].filter((file) => files.get(file)!.includes(text));

describe('an action imported by a client or hybrid page', () => {
  it.each(Object.entries(WAYS))('is a fetch stub through %s', async (_way, app) => {
    const root = writeApp(app);
    const id = app.id ?? 'order#order';

    await build(root);
    const files = downloads(root);
    expect(holding(files, SERVER_ONLY)).toEqual([]);
    // The bundle, its brotli copy and its gzip copy were all looked at.
    expect(holding(files, id).map((file) => basename(file).replace(/^cart\.\w+/, 'cart')).sort()).toEqual(['cart.js', 'cart.js.br', 'cart.js.gz']);
    expect(await idsCalledByClick(files)).toEqual([id]);

    const manifest = await buildManifest(root);
    expect(manifest.actions!.flatMap(({ moduleId, exports }) => exports.map((name) => `${moduleId}#${name}`))).toContain(id);
    const dev = await createDevBundler(root).browser(manifest.pages);
    expect(dev.get(CART)!.text).not.toContain(SERVER_ONLY);
    expect(dev.get(CART)!.text).toContain(JSON.stringify(id));
  }, 30_000);

  it('is a fetch stub in a chunk that two pages share', async () => {
    const root = writeApp({
      files: {
        ...PATHS,
        ...SPLITTING,
        [CART]: page(`import { order } from '@/actions/order';`),
        'src/pages/menu.tsx': page(`import { order } from '../actions/order';`),
      },
    });
    await build(root);
    const files = downloads(root);
    expect(holding(files, SERVER_ONLY)).toEqual([]);
    expect(holding(files, 'order#order').map((file) => basename(dirname(file)))).toEqual(['_chunks', '_chunks', '_chunks']);
  }, 30_000);

  it('cannot be imported as text', async () => {
    const root = writeApp({ files: { [CART]: page(`import source from '../actions/order.ts' with { type: 'text' };`, 'source') } });
    await expect(build(root)).rejects.toThrow('No matching export in "src/actions/order.ts" for import "default"');
  }, 30_000);
});

describe('an index file that passes on an action through a file outside the folder', () => {
  it('gives a page the new action once that file names another one', async () => {
    const root = writeApp({
      files: {
        ...barrel(`export * from '../lib/shop';`),
        'src/lib/shop.ts': `export { order } from '../actions/order';`,
        'src/actions/pay.ts': action('pay'),
        [CART]: page(`import { order } from '@/actions';`),
      },
    });
    await build(root);
    expect(await idsCalledByClick(downloads(root))).toEqual(['order#order']);

    // esbuild never loads this file for the page. The cache and the dev server
    // have to know of it all the same.
    writeFileSync(join(root, 'src/lib/shop.ts'), `export { pay as order } from '../actions/pay';`);
    await build(root);
    expect(await idsCalledByClick(downloads(root))).toEqual(['pay#pay']);
    const dev = await createDevBundler(root).browser((await buildManifest(root)).pages);
    expect(dev.get(CART)!.inputs).toContain('src/lib/shop.ts');
  }, 30_000);
});

describe('anything else in an actions folder', () => {
  it.each(Object.entries(REFUSED))('stops the build and the dev bundle of a page that uses %s', async (_what, app) => {
    const root = writeApp(app);
    await expect(build(root)).rejects.toThrow(`[vura] The browser code of src/pages/cart.tsx ${app.error} Files in src/actions/ stay on the server`);
    expect(existsSync(join(root, 'dist'))).toBe(false);
    await expect(createDevBundler(root).browser((await buildManifest(root)).pages)).rejects.toThrow(app.error);
  }, 30_000);
});

describe('an action file that reaches a browser bundle all the same', () => {
  // The plugin tells files apart by path, so a hard link is a file it does not
  // know. It stands for any way in that nobody thought of.
  it.each([
    ['', {}, `import { order } from '../lib/api';`, undefined],
    [', with splitting and import()', SPLITTING, '', `import('../lib/api').then((m) => m.order('tea'))`],
  ])('stops the build, which names the page, the action and the import%s', async (_mode, config, imports, call) => {
    const root = writeApp({ files: { ...config, 'src/lib/api.ts': `export { order } from './copy';`, [CART]: page(imports, call) } });
    linkSync(join(root, ORDER), join(root, 'src/lib/copy.ts'));

    await expect(build(root)).rejects.toThrow(
      '[vura] src/actions/order.ts is server code, but its source is in the browser bundle of src/pages/cart.tsx: ' +
      'src/lib/api.ts imports it as "./copy".',
    );
    expect(existsSync(join(root, 'dist'))).toBe(false);
  }, 30_000);

  it('stops the build as a copy, which some package managers make of a "file:" dependency', async () => {
    const root = writeApp({ files: { 'node_modules/@shop/actions/order.ts': action(), [CART]: page(`import { order } from '@shop/actions/order';`) } });
    await expect(build(root)).rejects.toThrow('src/pages/cart.tsx imports it as "@shop/actions/order".');
  }, 30_000);

  it('is not brought back from the cache when a link in its way moves', async () => {
    const root = writeApp({
      files: { 'src/actions/order.ts': `${action()}// the first folder`, 'shared/b/order.ts': action(), [CART]: page(`import { order } from '../../shared/b/order';`) },
      symlinks: { 'src/actions': 'shared/a' },
    });
    await build(root);
    // Not an action so far, but an ordinary file.
    expect(holding(downloads(root), SERVER_ONLY)).toHaveLength(3);

    rmSync(join(root, 'src/actions'));
    symlinkSync('../shared/b', join(root, 'src/actions'));
    await build(root);
    expect(holding(downloads(root), SERVER_ONLY)).toEqual([]);
    expect(await idsCalledByClick(downloads(root))).toEqual(['order#order']);
  }, 30_000);
});
