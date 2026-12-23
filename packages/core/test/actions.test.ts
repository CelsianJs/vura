/**
 * Server actions — registry, id scheme, CSRF gates, dispatch, and the build
 * plugin that keeps action source out of the browser.
 *
 * The plugin test runs a real esbuild. Asserting that a secret is absent from
 * generated output is only worth anything if the output was generated the way
 * the CLI generates it.
 */

import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { linkSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  actionRegistry,
  registerActionModules,
  actionId,
  dispatchAction,
  issueActionToken,
  csrfCookieName,
  csrfSetCookie,
  isSameOrigin,
  isSecureRequest,
  timingSafeEqual,
  type ActionRequestLike,
} from '../src/runtime/actions.js';
import { actionModuleId, extractActionExports } from '../src/actions-scan.js';
import { generateActionStub, vuraActionsStubPlugin } from '../src/actions-build.js';
import { badRequest, notFound } from '../src/errors.js';

const tmpDirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vura-actions-'));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

const ORIGIN = 'http://localhost:3000';
const TOKEN = 'a'.repeat(64);

function req(overrides: Partial<ActionRequestLike> = {}): ActionRequestLike {
  return {
    method: 'POST',
    url: `${ORIGIN}/__vura/action`,
    headers: {
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      cookie: `vura-csrf=${TOKEN}`,
      'x-vura-csrf': TOKEN,
      'x-vura-action': 'todos#add',
      ...overrides.headers,
    },
    body: { args: [] },
    ...('body' in overrides ? { body: overrides.body } : {}),
    ...(overrides.url ? { url: overrides.url } : {}),
    ...(overrides.method ? { method: overrides.method } : {}),
  };
}

beforeEach(() => {
  actionRegistry.clear();
});

// ─── Ids ───

describe('A1: the id scheme is derived from the path, not generated', () => {
  it('maps a file path to a module id', () => {
    expect(actionModuleId('src/actions/todos.ts')).toBe('todos');
    expect(actionModuleId('src/actions/admin/users.ts')).toBe('admin/users');
    expect(actionModuleId('src/actions/todos.js')).toBe('todos');
  });

  it('joins module and export with a hash', () => {
    expect(actionId('admin/users', 'ban')).toBe('admin/users#ban');
  });

  it('is stable across calls — the property what-fw’s random ids lack', () => {
    const first = actionModuleId('src/actions/todos.ts');
    const second = actionModuleId('src/actions/todos.ts');
    expect(first).toBe(second);
  });
});

describe('A2: exported function names are read from source', () => {
  it('finds function and const forms, and skips default', () => {
    const source = `
      export async function addTodo(text) {}
      export function removeTodo(id) {}
      export const toggleTodo = async (id) => {};
      const notExported = () => {};
      export default function page() {}
    `;
    const names = extractActionExports(source);
    expect(names).toContain('addTodo');
    expect(names).toContain('removeTodo');
    expect(names).toContain('toggleTodo');
    expect(names).not.toContain('notExported');
    expect(names).not.toContain('page');
  });

  it.each([
    ['a typed const', 'export const order: Fn = async (item) => item;'],
    ['a const with a function type', 'export const order: (item: string) => Promise<void> = async (item) => {};'],
    ['a const with an object type', 'export const order: { (item: string): void; meta: { by: string } } = make();'],
    ['a typed const without semicolons', 'export let other: Fn\nexport const order: Fn = async () => {}\nexport const MAX = 5'],
    ['a list', 'async function order() {}\nexport { order };'],
    ['a list with a new name', 'const place: Fn = async () => {};\nexport { type Fn, place as order, MAX };'],
    ['a value that is no function for sure', 'export const order = withAuth(async () => {});'],
    // A value that only starts as a literal can be a function.
    ['a choice', "export const order = 'x' in flags ? placeOrder : refuse;"],
    ['a member of an array', 'export const order = [placeOrder, refuse][0];'],
    ['a member of an object', 'export const order = { place() {} }\n  .place;'],
    ['a default', 'export const order = null ?? placeOrder;'],
    ['a comment before the function', 'export const order = /* 5 */ async () => {};'],
    ['a function on the next line', 'export const order =\n  async () => {};'],
    // Nothing says that these stay what they are.
    ['a let that is given a function later', 'export let order = null;\norder = async () => {};'],
    ['a second const after a comma', 'export const order = 5, place = async () => {};'],
  ])('finds %s', (_what, source) => {
    expect(extractActionExports(source)).toContain('order');
  });

  it.each([
    '5', '-1.5', '10n', '5 * 1024 * 1024', '60 * 60 // an hour', "'tea'", '"black \\"tea\\""', '`tea ${size}`', "'tea' +\n  ' or coffee'",
    '/^\\S+@\\S+$/i', 'true', 'null', "/* sizes */ ['s', 'm'] as const", '{ tea: 1, fee(n) { return n; } }', '{} satisfies Fees', '[]',
  ])('skips a const that is plainly a literal: %s', (value) => {
    const rest = 'export async function order() {}';
    for (const source of [`export const FEES = ${value};\n${rest}`, `export const FEES: Fees = ${value}\n${rest}`, `const FEES = ${value}\nexport { FEES };\n${rest}`]) {
      expect(extractActionExports(source)).toEqual(['order']);
    }
  });

  it('skips default in a list as well', () => {
    expect(extractActionExports('async function order() {}\nexport { order, order as default };')).toEqual(['order']);
  });

  it('reads no name in a comment or a text', () => {
    const source = `
      // export function delete(id) {}
      /* export const old = async () => {}; */
      const example = 'export async function text() {}';
      export async function order() {}
    `;
    expect(extractActionExports(source)).toEqual(['order']);
  });
});

// ─── Registry ───

describe('A3: the registry survives the bundle split', () => {
  it('registers every function export and skips the rest', () => {
    registerActionModules({
      todos: {
        addTodo: async () => 1,
        LIMIT: 50,
        schema: { parse: () => {} },
      },
    });
    expect(actionRegistry.ids()).toEqual(['todos#addTodo']);
  });

  it('is reachable through globalThis, so a second copy of this module shares it', () => {
    registerActionModules({ todos: { addTodo: async () => 1 } });
    // A separately bundled copy would hold a different module-level Map but the
    // same well-known symbol. Reading it directly is how the other copy sees it.
    const shared = (globalThis as any)[Symbol.for('vura.actions.registry')];
    expect(shared).toBeInstanceOf(Map);
    expect(shared.has('todos#addTodo')).toBe(true);
  });
});

// ─── CSRF and origin ───

describe('A4: the origin gate fails closed', () => {
  it('accepts a same-origin fetch', () => {
    expect(isSameOrigin(req())).toBe(true);
  });

  it('rejects a cross-site fetch', () => {
    expect(isSameOrigin(req({ headers: { 'sec-fetch-site': 'cross-site' } }))).toBe(false);
  });

  it('rejects same-site, which a sibling subdomain can reach', () => {
    expect(isSameOrigin(req({ headers: { 'sec-fetch-site': 'same-site' } }))).toBe(false);
  });

  it('falls back to comparing Origin against the request host', () => {
    const same = req({ headers: { 'sec-fetch-site': undefined, origin: ORIGIN } });
    expect(isSameOrigin(same)).toBe(true);
    const other = req({ headers: { 'sec-fetch-site': undefined, origin: 'http://evil.test' } });
    expect(isSameOrigin(other)).toBe(false);
  });

  it('counts the port as part of the origin', () => {
    const otherPort = req({ headers: { 'sec-fetch-site': undefined, origin: 'http://localhost:4000' } });
    expect(isSameOrigin(otherPort)).toBe(false);
  });

  it('rejects a request carrying neither header', () => {
    expect(isSameOrigin(req({ headers: { 'sec-fetch-site': undefined, origin: undefined } }))).toBe(false);
  });
});

describe('A5: the token cookie is scoped as tightly as the scheme allows', () => {
  it('uses the __Host- prefix over https, which a subdomain cannot set', () => {
    expect(csrfCookieName(true)).toBe('__Host-vura-csrf');
    expect(csrfCookieName(false)).toBe('vura-csrf');
  });

  it('sets HttpOnly and SameSite, and Secure only when it can', () => {
    const secure = csrfSetCookie(TOKEN, true);
    expect(secure).toContain('HttpOnly');
    expect(secure).toContain('SameSite=Lax');
    expect(secure).toContain('Secure');
    expect(csrfSetCookie(TOKEN, false)).not.toContain('Secure');
  });

  it('reads the scheme from x-forwarded-proto ahead of the URL', () => {
    expect(isSecureRequest(req({ headers: { 'x-forwarded-proto': 'https' } }))).toBe(true);
    expect(isSecureRequest(req())).toBe(false);
  });

  it('compares tokens without an early exit on the first differing byte', () => {
    expect(timingSafeEqual('abc', 'abc')).toBe(true);
    expect(timingSafeEqual('abc', 'abd')).toBe(false);
    expect(timingSafeEqual('abc', 'ab')).toBe(false);
    // A prefix of the expected value, from either side, is not a match.
    expect(timingSafeEqual('ab', 'abc')).toBe(false);
    expect(timingSafeEqual('', 'abc')).toBe(false);
  });
});

describe('A6: issuing a token', () => {
  it('sets the cookie and returns the same value in the body', () => {
    const outcome = issueActionToken(req({ method: 'GET' }));
    expect(outcome.status).toBe(200);
    const token = (outcome.body as { token: string }).token;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(outcome.setCookie).toContain(`vura-csrf=${token}`);
  });

  it('refuses to issue one cross-origin', () => {
    const outcome = issueActionToken(req({ method: 'GET', headers: { 'sec-fetch-site': 'cross-site' } }));
    expect(outcome.status).toBe(403);
    expect(outcome.setCookie).toBeUndefined();
  });

  it('issues a different token each time', () => {
    const a = (issueActionToken(req({ method: 'GET' })).body as { token: string }).token;
    const b = (issueActionToken(req({ method: 'GET' })).body as { token: string }).token;
    expect(a).not.toBe(b);
  });
});

// ─── Dispatch ───

describe('A7: every gate runs before the action does', () => {
  beforeEach(() => {
    registerActionModules({ todos: { add: async (text: string) => ({ text }) } });
  });

  it.each(['%', '%ZZ', '%E0%A4%A'])('rejects a malformed cookie %s without invoking the action', async (cookie) => {
    let calls = 0;
    registerActionModules({ todos: { add: () => { calls++; return null; } } });
    const outcome = await dispatchAction(req({ headers: { cookie: `vura-csrf=${cookie}` } }));
    expect(outcome.status).toBe(403);
    expect(calls).toBe(0);
  });

  it.each(['%ZZ'.repeat(22), 'g'.repeat(64), 'A'.repeat(64)])(
    'rejects a cookie that is not a minted token even when the header repeats it: %s',
    async (token) => {
      let calls = 0;
      registerActionModules({ todos: { add: () => { calls++; return null; } } });
      const outcome = await dispatchAction(req({ headers: { cookie: `vura-csrf=${token}`, 'x-vura-csrf': token } }));
      expect(outcome.status).toBe(403);
      expect(calls).toBe(0);
    },
  );

  it('reads the CSRF cookie with the shared parser: the first of two same-named cookies wins', async () => {
    const stale = 'b'.repeat(64);
    const outcome = await dispatchAction(req({ headers: { cookie: `vura-csrf=${TOKEN}; vura-csrf=${stale}` } }));
    expect(outcome.status).toBe(200);
    const shadowed = await dispatchAction(req({ headers: { cookie: `vura-csrf=${stale}; vura-csrf=${TOKEN}` } }));
    expect(shadowed.status).toBe(403);
  });

  it('still accepts a valid percent-encoded token cookie', async () => {
    const outcome = await dispatchAction(req({ headers: { cookie: `vura-csrf=${'%61'.repeat(64)}` } }));
    expect(outcome.status).toBe(200);
  });

  it('runs the action when every gate passes', async () => {
    const outcome = await dispatchAction(req({ body: { args: ['milk'] } }));
    expect(outcome.status).toBe(200);
    expect(outcome.body).toEqual({ result: { text: 'milk' } });
  });

  it('rejects cross-origin', async () => {
    const outcome = await dispatchAction(req({ headers: { 'sec-fetch-site': 'cross-site' } }));
    expect(outcome.status).toBe(403);
  });

  it('rejects a non-JSON content type, which is what a cross-site form can send', async () => {
    const outcome = await dispatchAction(
      req({ headers: { 'content-type': 'application/x-www-form-urlencoded' } }),
    );
    expect(outcome.status).toBe(415);
  });

  it('rejects a missing token', async () => {
    const outcome = await dispatchAction(req({ headers: { 'x-vura-csrf': undefined } }));
    expect(outcome.status).toBe(403);
  });

  it('rejects a header that is only a prefix of the cookie token', async () => {
    for (const header of [TOKEN.slice(0, 1), TOKEN.slice(0, 63)]) {
      expect((await dispatchAction(req({ headers: { 'x-vura-csrf': header } }))).status, header).toBe(403);
    }
  });

  it('rejects a token with anything after its 64 hex digits, even when the header repeats it', async () => {
    let calls = 0;
    registerActionModules({ todos: { add: () => { calls++; return null; } } });
    const token = `${TOKEN}0`;
    const outcome = await dispatchAction(req({ headers: { cookie: `vura-csrf=${token}`, 'x-vura-csrf': token } }));
    expect(outcome.status).toBe(403);
    expect(calls).toBe(0);
  });

  it('rejects a token that does not match the cookie', async () => {
    const outcome = await dispatchAction(req({ headers: { 'x-vura-csrf': 'b'.repeat(64) } }));
    expect(outcome.status).toBe(403);
  });

  it('rejects a missing action header', async () => {
    const outcome = await dispatchAction(req({ headers: { 'x-vura-action': undefined } }));
    expect(outcome.status).toBe(400);
  });

  it('rejects arguments that are not an array', async () => {
    const outcome = await dispatchAction(req({ body: { args: { __proto__: {} } } }));
    expect(outcome.status).toBe(400);
  });

  it('rejects an oversized argument list', async () => {
    const outcome = await dispatchAction(
      req({ body: { args: ['x'.repeat(2048)] } }),
      { maxBodyBytes: 100 },
    );
    expect(outcome.status).toBe(413);
  });

  it('accepts an argument list exactly at maxBodyBytes and refuses one byte more', async () => {
    const args = ['abc']; // JSON '["abc"]' is 7 bytes
    expect((await dispatchAction(req({ body: { args } }), { maxBodyBytes: 7 })).status).toBe(200);
    expect((await dispatchAction(req({ body: { args } }), { maxBodyBytes: 6 })).status).toBe(413);
  });

  it('returns 404 for an unknown action without echoing the id', async () => {
    const outcome = await dispatchAction(req({ headers: { 'x-vura-action': 'ghost#gone' } }));
    expect(outcome.status).toBe(404);
    expect(JSON.stringify(outcome.body)).not.toContain('ghost#gone');
  });

  it('serialises an undefined return as null rather than dropping the field', async () => {
    registerActionModules({ noop: { run: async () => undefined } });
    const outcome = await dispatchAction(req({ headers: { 'x-vura-action': 'noop#run' } }));
    expect(outcome.body).toEqual({ result: null });
  });
});

describe('A8: errors cross the boundary with their intent intact', () => {
  it('keeps a deliberate 404 a 404', async () => {
    registerActionModules({ todos: { get: async () => { throw notFound('No such todo'); } } });
    const outcome = await dispatchAction(req({ headers: { 'x-vura-action': 'todos#get' } }));
    expect(outcome.status).toBe(404);
    expect((outcome.body as { error: string }).error).toBe('No such todo');
  });

  it('keeps a deliberate 400 a 400', async () => {
    registerActionModules({ todos: { add: async () => { throw badRequest('Text required'); } } });
    const outcome = await dispatchAction(req({ headers: { 'x-vura-action': 'todos#add' } }));
    expect(outcome.status).toBe(400);
  });

  it('recognises an HttpError from another bundle, where instanceof is false', async () => {
    // What a separately bundled copy of core produces: same shape, same toJSON,
    // different class object. `instanceof HttpError` is false for this value.
    class ForeignHttpError extends Error {
      statusCode = 404;
      code = 'NOT_FOUND';
      toJSON() {
        return { error: this.message, code: this.code };
      }
    }
    const foreign = new ForeignHttpError('Gone from another bundle');
    expect(foreign instanceof (badRequest('x').constructor as any)).toBe(false);

    registerActionModules({ todos: { get: async () => { throw foreign; } } });
    const outcome = await dispatchAction(req({ headers: { 'x-vura-action': 'todos#get' } }));
    expect(outcome.status).toBe(404);
    expect((outcome.body as { error: string }).error).toBe('Gone from another bundle');
  });

  it('sanitises an unexpected error in production, keeping the message off the wire', async () => {
    registerActionModules({
      todos: { add: async () => { throw new Error('postgres://user:pw@db.internal/prod'); } },
    });
    const outcome = await dispatchAction(
      req({ headers: { 'x-vura-action': 'todos#add' } }),
      { errorMode: 'production' },
    );
    expect(outcome.status).toBe(500);
    expect(JSON.stringify(outcome.body)).not.toContain('db.internal');
  });
});

// ─── The build plugin ───

describe('A9: the stub swap', () => {
  it('generates one wrapper per export, each naming its id', () => {
    const stub = generateActionStub('admin/users', ['ban', 'unban']);
    expect(stub).toContain('export function ban(...args)');
    expect(stub).toContain('"admin/users#ban"');
    expect(stub).toContain('"admin/users#unban"');
  });

  it('is a module even without an action, so that a missing name is an error', () => {
    expect(generateActionStub('empty', [])).toContain('export {};');
  });

  it('never lets action source reach a browser bundle', async () => {
    const root = scratch();
    mkdirSync(join(root, 'src', 'actions'), { recursive: true });
    mkdirSync(join(root, 'src', 'pages'), { recursive: true });

    // A realistic action file: a secret, and an import that only exists on a
    // server. If esbuild bundled this file, the build would fail on `node:fs`
    // even before the secret leaked.
    writeFileSync(
      join(root, 'src', 'actions', 'todos.ts'),
      `import { readFileSync } from 'node:fs';
       const DB_URL = 'postgres://user:SUPER-SECRET-PASSWORD@db.internal/prod';
       export async function addTodo(text: string) {
         readFileSync('/etc/passwd');
         return { text, db: DB_URL };
       }`,
    );
    writeFileSync(
      join(root, 'src', 'pages', 'index.tsx'),
      `import { addTodo } from '../actions/todos';
       export default function Page() { return addTodo('milk'); }`,
    );

    const { build: esbuild } = await import('esbuild');
    const outfile = join(root, 'out.js');
    await esbuild({
      entryPoints: [join(root, 'src', 'pages', 'index.tsx')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      outfile,
      plugins: [vuraActionsStubPlugin({ projectRoot: root })],
    });

    const bundle = readFileSync(outfile, 'utf8');
    expect(bundle).not.toContain('SUPER-SECRET-PASSWORD');
    expect(bundle).not.toContain('db.internal');
    expect(bundle).not.toContain('/etc/passwd');
    // What it contains instead: the id and the transport.
    expect(bundle).toContain('todos#addTodo');
    expect(bundle).toContain('/__vura/action');
  });

  it('leaves imports outside src/actions alone', async () => {
    const root = scratch();
    mkdirSync(join(root, 'src', 'actions'), { recursive: true });
    mkdirSync(join(root, 'src', 'pages'), { recursive: true });
    writeFileSync(join(root, 'src', 'actions', 'todos.ts'), 'export async function add() {}');
    writeFileSync(join(root, 'src', 'lib.ts'), "export const GREETING = 'ORDINARY-MODULE';");
    writeFileSync(
      join(root, 'src', 'pages', 'index.tsx'),
      `import { GREETING } from '../lib';
       export default function Page() { return GREETING; }`,
    );

    const { build: esbuild } = await import('esbuild');
    const outfile = join(root, 'out.js');
    await esbuild({
      entryPoints: [join(root, 'src', 'pages', 'index.tsx')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      outfile,
      plugins: [vuraActionsStubPlugin({ projectRoot: root })],
    });

    expect(readFileSync(outfile, 'utf8')).toContain('ORDINARY-MODULE');
  });
});

// ─── The TypeScript `.js` specifier ───

describe('A9: an action imported with an explicit .js extension', () => {
  /** A project whose action file holds a canary and whose page imports it. */
  function project(pageImport: string): string {
    const root = scratch();
    mkdirSync(join(root, 'src', 'actions'), { recursive: true });
    mkdirSync(join(root, 'src', 'pages'), { recursive: true });
    writeFileSync(
      join(root, 'src', 'actions', 'leaky.ts'),
      // Deliberately does NOT look like a real credential. A canary shaped like
      // one (an `sk-` prefix, say) trips gitleaks in CI, and the test needs a
      // string that is unique, not one that is realistic.
      `const API_KEY = 'vura-action-boundary-canary-do-not-ship';
       export async function fetchReport(id: string) { return { id, key: API_KEY }; }`,
    );
    writeFileSync(
      join(root, 'src', 'pages', 'hybrid.tsx'),
      `import { fetchReport } from '${pageImport}';
       export default function Page() { return fetchReport('r1'); }`,
    );
    return root;
  }

  async function bundle(root: string): Promise<string> {
    const { build: esbuild } = await import('esbuild');
    const outfile = join(root, 'out.js');
    await esbuild({
      entryPoints: [join(root, 'src', 'pages', 'hybrid.tsx')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      outfile,
      plugins: [vuraActionsStubPlugin({ projectRoot: root })],
    });
    return readFileSync(outfile, 'utf8');
  }

  it('keeps the module id extension-free through the remap', () => {
    expect(actionModuleId(join('src', 'actions', 'admin', 'users.cts'))).toBe('admin/users');
    expect(actionModuleId(join('src', 'actions', 'esm.mts'))).toBe('esm');
  });

  it('stubs the import instead of inlining the secret', async () => {
    const output = await bundle(project('../actions/leaky.js'));
    expect(output).not.toContain('vura-action-boundary-canary-do-not-ship');
    expect(output).toContain('leaky#fetchReport');
    expect(output).toContain('/__vura/action');
  });

  it.each([['todos.ts', 'todos.js'], ['widget.tsx', 'widget.jsx']])('finds %s behind %s', async (file, specifier) => {
    const root = project(`../actions/${specifier}`);
    writeFileSync(join(root, 'src', 'actions', file), readFileSync(join(root, 'src', 'actions', 'leaky.ts')));
    const output = await bundle(root);
    expect(output).not.toContain('vura-action-boundary-canary-do-not-ship');
    expect(output).toContain(`${specifier.split('.')[0]}#fetchReport`);
  });

  it.each([['esm.mts', 'esm.mjs'], ['cjs.cts', 'cjs.cjs']])('stops at %s behind %s, which the server does not register', async (file, specifier) => {
    const root = project(`../actions/${specifier}`);
    writeFileSync(join(root, 'src', 'actions', file), readFileSync(join(root, 'src', 'actions', 'leaky.ts')));
    await expect(bundle(root)).rejects.toThrow(`uses fetchReport from src/actions/${file}. Files in src/actions/ stay on the server`);
  });

  it.each(['../actions/ghost.js', '../lib/ghost.js'])('leaves an import of a missing file to esbuild: %s', async (specifier) => {
    await expect(bundle(project(specifier))).rejects.toThrow(`Could not resolve "${specifier}"`);
  });
});

// ─── Which files are actions ───

describe('A9: the files under src/actions, whatever leads to them', () => {
  const CANARY = 'vura-action-boundary-canary-do-not-ship';
  const ACTION = `const key = '${CANARY}';\nexport async function add(text: string) { return key + text; }\n`;

  function project(files: Record<string, string>): string {
    const root = scratch();
    for (const [file, content] of Object.entries({ 'src/actions/todos.ts': ACTION, ...files })) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), content);
    }
    return root;
  }

  async function bundle(root: string, projectRoot = root, entry = 'src/pages/index.tsx'): Promise<string> {
    const { build: esbuild } = await import('esbuild');
    const result = await esbuild({
      entryPoints: [entry],
      absWorkingDir: root,
      bundle: true,
      format: 'esm',
      platform: 'browser',
      minify: true,
      write: false,
      plugins: [vuraActionsStubPlugin({ projectRoot })],
    });
    return result.outputFiles[0]!.text;
  }

  it('are found when the project root is itself a symlink', async () => {
    // esbuild reports a file by its resolved path, while the project root
    // arrives as typed. A plugin that compares the two forms finds no action.
    const root = project({
      'src/actions/limits.ts': `export const MAX = 5;`,
      'src/pages/index.tsx': `import { add } from '../actions/todos';\nadd('milk');`,
      'src/pages/limits.tsx': `import { MAX } from '../actions/limits';\nconsole.log(MAX);`,
    });
    const typed = join(scratch(), 'linked');
    symlinkSync(root, typed);
    for (const [dir, projectRoot] of [[root, typed], [typed, root]] as const) {
      const output = await bundle(dir, projectRoot);
      expect(output).not.toContain(CANARY);
      expect(output).toContain('todos#add');
      await expect(bundle(dir, projectRoot, 'src/pages/limits.tsx')).rejects.toThrow('src/pages/limits.tsx uses MAX from src/actions/limits.ts.');
    }
  });

  it('are read again for each build of a context, which `vura dev` keeps', async () => {
    const root = project({ 'src/actions/index.ts': `export { add } from './todos';`, 'src/pages/index.tsx': `import { add } from '../actions';\nadd('milk');` });
    const { context } = await import('esbuild');
    const kept = await context({
      entryPoints: ['src/pages/index.tsx'], absWorkingDir: root, bundle: true, format: 'esm', write: false,
      plugins: [vuraActionsStubPlugin({ projectRoot: root })],
    });
    expect((await kept.rebuild()).outputFiles![0]!.text).toContain('todos#add');
    writeFileSync(join(root, 'src/actions/shop.ts'), ACTION.replace('add', 'buy'));
    writeFileSync(join(root, 'src/actions/index.ts'), `export { buy as add } from './shop';`);
    expect((await kept.rebuild()).outputFiles![0]!.text).toContain('shop#buy');
    await kept.dispose();
  });

  it('are those the server registers, and a folder that is a link holds none', async () => {
    const root = project({ 'shared/users.ts': ACTION, 'src/pages/index.tsx': `import { add } from '../actions/team/users';\nadd('milk');` });
    symlinkSync(join('..', '..', 'shared'), join(root, 'src', 'actions', 'team'));
    await expect(bundle(root)).rejects.toThrow('[vura] The browser code of src/pages/index.tsx uses src/actions/team/users.ts. Files in src/actions/ stay');
  });

  it.each([
    ['a path', `import { fmt } from '../lib/fmt';`, []],
    ['an alias', `import { fmt } from '@/lib/fmt';`, []],
    ['a path in the folder', `import { fmt } from '../actions/lib/fmt';`, ['src/actions/lib/fmt.ts']],
    ['an alias in the folder', `import { fmt } from '@/actions/lib/fmt';`, ['src/actions/lib/fmt.ts']],
    ['both', `import { fmt } from '@/lib/fmt';\nimport { fmt as own } from '@/actions/lib/fmt';\nconsole.log(own);`, ['src/actions/lib/fmt.ts']],
  ])('leave an ordinary file alone that a link leads to, unless the import goes through the link: %s', async (_way, line, refused) => {
    const root = project({
      'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }',
      'src/lib/fmt.ts': `export const fmt = (n: number) => n + ' ordinary-euros';`,
      'src/pages/index.tsx': `${line}\nconsole.log(fmt(2));`,
    });
    symlinkSync(join('..', 'lib'), join(root, 'src', 'actions', 'lib'));
    if (refused.length === 0) expect(await bundle(root)).toContain('ordinary-euros');
    else await expect(bundle(root)).rejects.toThrow(`uses ${refused[0]}. Files in src/actions/ stay`);
  });

  it('include one that is a link itself, but only by its name in the folder', async () => {
    const files = { 'shared/users.ts': ACTION, 'src/pages/index.tsx': `import { add } from '../actions/users';\nadd('milk');` };
    const root = project(files);
    symlinkSync(join('..', '..', 'shared', 'users.ts'), join(root, 'src', 'actions', 'users.ts'));
    const output = await bundle(root);
    expect(output).not.toContain(CANARY);
    expect(output).toContain('users#add');

    writeFileSync(join(root, 'src/pages/index.tsx'), `import { add } from '../../shared/users';\nadd('milk');`);
    await expect(bundle(root)).rejects.toThrow(
      '[vura] src/pages/index.tsx imports shared/users.ts as "../../shared/users", but src/actions/users.ts is a link to it',
    );
  });

  const VURA = { '@celsian/vura-core': '*' };

  it.each([
    ['dependencies', { dependencies: VURA }],
    ['devDependencies', { devDependencies: VURA }],
    ['devDependencies, beside a peer', { devDependencies: VURA, peerDependencies: VURA }],
  ])('include those of another app, a package with Vura in its %s, which have no server here', async (_where, fields) => {
    const root = project({
      'admin/package.json': JSON.stringify({ name: '@shop/admin', ...fields }),
      'admin/src/actions/users.ts': ACTION,
      'node_modules/@shop/keep.js': '',
      'src/pages/index.tsx': `import { add } from '@shop/admin/src/actions/users';\nadd('milk');`,
    });
    symlinkSync(join('..', '..', 'admin'), join(root, 'node_modules', '@shop', 'admin'));
    await expect(bundle(root)).rejects.toThrow('uses add from admin/src/actions/users.ts. Files in src/actions/ stay on the server, and a page gets only the server actions of its own app');
  });

  it.each([
    ['without Vura', { dependencies: { redux: '*' } }],
    ['with Vura as a peer alone', { peerDependencies: VURA }],
  ])('do not include a folder of the same name in a package %s', async (_what, fields) => {
    const root = project({
      'store/package.json': JSON.stringify({ name: '@shop/store', ...fields }),
      'store/src/actions/cart.ts': `export const add = () => ({ type: 'ordinary-action-creator' });`,
      'src/pages/index.tsx': `import { add } from '../../store/src/actions/cart';\nconsole.log(add());`,
    });
    expect(await bundle(root)).toContain('ordinary-action-creator');
  });

  it('do not include the rest of the project when a link leads back up', async () => {
    const root = project({ 'src/lib.ts': `export const greeting = () => 'ordinary-module';`, 'src/pages/index.tsx': `import { greeting } from '../lib';\nconsole.log(greeting());` });
    symlinkSync('..', join(root, 'src', 'actions', 'up'));
    expect(await bundle(root)).toContain('ordinary-module');
  });

  it.each(['nowhere', 'itself'])('do not include a link to %s', async (target) => {
    const root = project({ 'src/pages/index.tsx': `import { add } from '../actions/todos';\nadd('milk');` });
    symlinkSync(target, join(root, 'src', 'actions', 'itself'));
    expect(await bundle(root)).toContain('todos#add');
  });

  it('do not include a dependency with an src/actions folder of its own', async () => {
    const root = project({
      'node_modules/todos/src/actions/todos.js': `export const add = () => 'ordinary-package';`,
      'src/pages/index.tsx': `import { add } from 'todos/src/actions/todos.js';\nconsole.log(add());`,
    });
    expect(await bundle(root)).toContain('ordinary-package');
  });

  it('do not include what the folder has installed, when it is a package itself', async () => {
    // pnpm links each dependency of a workspace package into its node_modules.
    const root = project({
      'node_modules/todos/index.js': `export const add = () => 'ordinary-package';`,
      'src/actions/node_modules/keep.js': '',
      'src/pages/index.tsx': `import { add } from 'todos';\nconsole.log(add());`,
    });
    symlinkSync(join('..', '..', '..', 'node_modules', 'todos'), join(root, 'src', 'actions', 'node_modules', 'todos'));
    expect(await bundle(root)).toContain('ordinary-package');
  });

  it('go by their own name when another one links to them', async () => {
    const root = project({ 'src/pages/index.tsx': `import { add } from '../actions/zz';\nadd('milk');` });
    symlinkSync('todos.ts', join(root, 'src', 'actions', 'zz.ts'));
    expect(await bundle(root)).toContain('todos#add');
  });

  describe('give a page nothing but their actions', () => {
    const WITH_MORE = `${ACTION}export const MAX = 5;\nexport const FEES = { milk: 1 };\nexport class Basket {}\nexport default async function save() {}\n`;
    const refused = (what: string) => `[vura] The browser code of src/pages/index.tsx uses ${what}. Files in src/actions/ stay on the server, ` +
      'and a page gets only the server actions of its own app. Move anything else that the browser needs to a file outside src/actions/ ' +
      'and import it from there. An action is a function, async or not, written as "export function name() {}" or ' +
      '"export const name = () => {}", or written so without "export" and listed in "export { name }". Its name has only ASCII letters, ' +
      'digits, "_" and "$". Its file ends in .ts, .tsx, .js or .mjs and is in no folder that is a link or starts with "_". ' +
      'An import(), a require() and a namespace passed around use every export of a file.';

    it.each([
      ['a name', `import { add, MAX } from '../actions/todos';\nadd('milk', MAX);`, 'MAX from src/actions/todos.ts'],
      ['several names', `import { MAX, Basket, FEES } from '../actions/todos';\nnew Basket(MAX, FEES);`, 'Basket, FEES, MAX from src/actions/todos.ts'],
      ['the default export', `import save from '../actions/todos';\nsave();`, 'default from src/actions/todos.ts'],
      ['a namespace', `import * as todos from '../actions/todos';\ntodos.add('milk', todos.MAX);`, 'MAX from src/actions/todos.ts'],
      ['a namespace passed around', `import * as todos from '../actions/todos';\nconsole.log(todos);`, 'Basket, FEES, MAX, default from src/actions/todos.ts'],
      ['import()', `import('../actions/todos').then((todos) => todos.add('milk', todos.MAX));`, 'Basket, FEES, MAX, default from src/actions/todos.ts'],
      ['require()', `const { add, MAX } = require('../actions/todos');\nadd('milk', MAX);`, 'Basket, FEES, MAX, default from src/actions/todos.ts'],
      ['a file outside that passes on names', `import { MAX } from '../lib/names';\nconsole.log(MAX);`, 'MAX from src/actions/todos.ts'],
      ['a file outside that passes on all', `import { MAX } from '../lib/all';\nconsole.log(MAX);`, 'MAX from src/actions/todos.ts'],
    ])('and stop the build when browser code takes more by %s', async (_way, page, what) => {
      const root = project({
        'src/actions/todos.ts': WITH_MORE,
        // In a .ts file esbuild takes a name it cannot find for a type, and says nothing.
        'src/lib/names.ts': `export { add, MAX } from '../actions/todos';`,
        'src/lib/all.ts': `export * from '../actions/todos';`,
        'src/pages/index.tsx': page,
      });
      await expect(bundle(root)).rejects.toThrow(refused(what));
    });

    it.each([
      ['an import that browser code does not use', `import { add, MAX } from '../actions/todos';\nadd('milk');`],
      ['a loader, which stays on the server', `import { add, MAX } from '../actions/todos';\nexport const loader = () => MAX;\nadd('milk');`],
      ['a loader with a helper', `import { db } from '../actions/_db';\nimport { add } from '../actions/todos';\nexport const loader = () => db();\nadd('milk');`],
      ['a type', `import type { Todo } from '../actions/types';\nimport { add } from '../actions/todos';\nconst todo: Todo = { text: 'milk' };\nadd(todo.text);`],
      ['a type with an import that stays', `import { type Todo } from '../actions/types';\nimport { add } from '../actions/todos';\nconst todo: Todo = { text: 'milk' };\nadd(todo.text);`],
    ])('but allow %s', async (_what, page) => {
      const root = project({
        'tsconfig.json': '{ "compilerOptions": { "verbatimModuleSyntax": true } }',
        'src/actions/todos.ts': WITH_MORE,
        'src/actions/_db.ts': `export const db = () => '${CANARY}';`,
        'src/actions/types.ts': `/*! (c) Shop */\n'use server';\nexport interface Todo { text: string }`,
        // The entry of a page (generateClientPageEntry) takes its default export and no loader.
        'src/pages/index.tsx': page,
        'src/entry.ts': `import * as page from './pages/index';\nconsole.log(page.default);`,
      });
      const output = await bundle(root, root, 'src/entry.ts');
      expect(output).not.toContain(CANARY);
      expect(output).toContain('todos#add');
    });

    it.each([
      ['src/actions/_shared/price.ts', `export const fmt = (n: number) => n + ' euros';`, 'fmt from '],
      ['src/actions/price.jsx', `export const fmt = (n) => n + ' euros';`, 'fmt from '],
      ['src/actions/price.json', `{ "fmt": "euros" }`, 'fmt from '],
      ['src/actions/limits.ts', `export const fmt = 5;`, 'fmt from '],
      // The names of these are not known before they run, or there are none.
      ['src/actions/price.cjs', `exports.fmt = (n) => n + ' euros';`, ''],
      ['src/actions/setup.ts', `console.log('${CANARY}');`, ''],
      ['src/actions/form.css', `button { color: red }`, ''],
    ])('and stop the build at %s, which the server does not register', async (file, source, what) => {
      const root = project({ [file]: source, 'src/pages/index.tsx': `import { fmt } from '../${file.slice(4)}';\nconsole.log(fmt);` });
      await expect(bundle(root)).rejects.toThrow(refused(`${what}${file}`));
      if (what) return;
      writeFileSync(join(root, 'src/pages/index.tsx'), `import '../${file.slice(4)}';`);
      await expect(bundle(root)).rejects.toThrow(refused(file));
    });

    it.each([
      ['that gets its value later', `let add;\nadd = async () => {};\nexport { add };`, 'add'],
      ['by destructuring', `export const { add } = { add: async () => {} };`, 'add'],
      ['a generator', `export async function* add() {}`, 'add'],
      ['with a letter outside ASCII', `export async function hinzufügen() {}`, 'hinzufügen'],
    ])('and say how to write an action at a function %s', async (_how, source, name) => {
      const root = project({ 'src/actions/shop.ts': source, 'src/pages/index.tsx': `import { ${name} } from '../actions/shop';\n${name}();` });
      await expect(bundle(root)).rejects.toThrow(refused(`${name} from src/actions/shop.ts`));
    });

    it('and name the page of a chunk', async () => {
      const root = project({
        'src/actions/todos.ts': WITH_MORE,
        'src/lib/cart.ts': `import { MAX } from '../actions/todos';\nexport const cart = () => console.log(MAX);`,
        'src/pages/index.tsx': `import('../lib/cart').then(({ cart }) => cart());`,
      });
      const { build: esbuild } = await import('esbuild');
      const result = await esbuild({
        entryPoints: ['src/pages/index.tsx'], absWorkingDir: root, outdir: 'out', bundle: true, splitting: true, format: 'esm', write: false,
        logLevel: 'silent', plugins: [vuraActionsStubPlugin({ projectRoot: root })],
      }).catch((error) => error);
      expect(result.errors.map(({ text }: { text: string }) => text)).toEqual([refused('MAX from src/actions/todos.ts')]);
    });
  });

  describe('pass on the actions of another file in the folder', () => {
    const TODOS = `${ACTION}export interface Todo { text: string }\n`;

    it.each([
      ['all', `export * from './todos';`, `import { add } from '@/actions';\nadd('milk');`],
      ['names', `export {\n  // the list\n  add,\n} from './todos';\nexport { MAX } from './limits';`, `import { add } from '@/actions';\nadd('milk');`],
      ['a new name', `export { add as create } from './todos';`, `import { create } from '@/actions';\ncreate('milk');`],
      ['all as one name', `export * as todos from './todos';`, `import { todos } from '@/actions';\ntodos.add('milk');`],
      ['an import', `import { add } from './todos';\nexport { add };`, `import { add } from '@/actions';\nadd('milk');`],
      ['an import of all', `import * as todos from './todos';\nexport { todos };`, `import { todos } from '@/actions';\ntodos.add('milk');`],
      ['a second file', `export * from './shop';`, `import { add } from '@/actions';\nadd('milk');`],
      ['a file outside', `export { create as add } from '../lib/shop';`, `import { add } from '@/actions';\nadd('milk');`],
      ['the default export of a file outside', `import add from '../lib/shop';\nexport { add };`, `import { add } from '@/actions';\nadd('milk');`],
      // esbuild cannot tell a type from a name that is not there.
      ['names, a type among them', `export { add, Todo } from './todos';`, `import('@/actions').then((actions) => actions.add('milk'));`],
      ['names, for require()', `export { add } from './shop';`, `require('@/actions').add('milk');`],
      ['names, next to some that lead elsewhere', `export * from './todos';\nexport { helper } from '../lib/helper';\nexport { readFile } from 'node:fs/promises';`, `import { add } from '@/actions';\nadd('milk');`],
    ])('by %s', async (_how, index, page) => {
      const root = project({
        'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }',
        'src/actions/todos.ts': TODOS,
        'src/actions/limits.ts': `export const MAX = 5;`,
        'src/actions/index.ts': index,
        'src/actions/shop/index.ts': `export * from '../todos';`,
        'src/lib/shop.ts': `export { add as create, add as default } from '../actions/todos';`,
        'src/lib/helper.ts': `export const helper = () => '${CANARY}';`,
        'src/pages/index.tsx': page,
      });
      const output = await bundle(root);
      expect(output).not.toContain(CANARY);
      expect(output).toContain('todos#add');
    });

    it.each([
      ['all', `export * from './users';`, `import { add } from '../actions';\nadd('milk');`],
      ['a name', `export { add } from './users.ts';`, `import { add } from '../actions/index.ts';\nadd('milk');`],
      ['all as one name', `export * as users from './users';`, `import { users } from '../actions';\nusers.add('milk');`],
    ])('by %s when that file is a link, which goes by its name in the folder', async (_how, index, page) => {
      const root = project({ 'shared/users.ts': ACTION, 'src/actions/index.ts': index, 'src/pages/index.tsx': page });
      symlinkSync(join('..', '..', 'shared', 'users.ts'), join(root, 'src', 'actions', 'users.ts'));
      const output = await bundle(root);
      expect(output).not.toContain(CANARY);
      expect(output).toContain('users#add');

      writeFileSync(join(root, 'src/pages/index.tsx'), `${page}\nimport { add as other } from '../../shared/users';\nother('milk');`);
      await expect(bundle(root)).rejects.toThrow('[vura] src/pages/index.tsx imports shared/users.ts as "../../shared/users", but src/actions/users.ts is a link to it');
    });

    it.each([
      ['a constant', `export { MAX as LIMIT } from './limits';`, `import { LIMIT } from '../actions';\nconsole.log(LIMIT);`, 'MAX from src/actions/limits.ts'],
      ['a name from elsewhere', `export { helper } from '../lib/helper';`, `import { helper } from '../actions';\nhelper();`, 'helper from src/actions/index.ts'],
      ['all of a file elsewhere', `export * from '../lib/helper';`, `import { helper } from '../actions';\nhelper();`, 'helper from src/actions/index.ts'],
      ['all of a file elsewhere, for import()', `export * from '../lib/all';`, `import('../actions').then((actions) => actions.helper());`, 'helper from src/actions/index.ts'],
    ])('but stop the build for %s', async (_what, index, page, what) => {
      const root = project({
        'src/actions/limits.ts': `export const MAX = 5;`,
        'src/actions/index.ts': index,
        'src/lib/helper.ts': `export const helper = () => 'help';`,
        'src/lib/all.ts': `export * from './helper';\nexport * from './all';`,
        'src/pages/index.tsx': page,
      });
      await expect(bundle(root)).rejects.toThrow(`uses ${what}. Files in src/actions/ stay on the server`);
    });

    it.each([`export * from './todos';`, `export { add, remove } from './todos';`])('and stop it for a name that nothing has: %s', async (index) => {
      const root = project({ 'src/actions/index.ts': index, 'src/pages/index.tsx': `import { remove } from '../actions';\nremove('milk');` });
      await expect(bundle(root)).rejects.toThrow('No matching export in "src/actions/index.ts" for import "remove"');
    });
  });

  it('can export an action by a name that no function can have', async () => {
    const root = project({
      'src/actions/todos.ts': `async function remove() { return '${CANARY}'; }\nexport { remove as delete };`,
      'src/pages/index.tsx': `import * as todos from '../actions/todos';\ntodos.delete('milk');`,
    });
    const output = await bundle(root);
    expect(output).not.toContain(CANARY);
    expect(output).toContain('todos#delete');
  });

  it('report a mistake in the file with its line', async () => {
    const root = project({ 'src/actions/todos.ts': `export async function add(text: string) {\n  return text +;\n}`, 'src/pages/index.tsx': `import { add } from '../actions/todos';\nadd('milk');` });
    const { errors } = await bundle(root).catch((error) => error);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ text: 'Unexpected ";"', location: { file: 'src/actions/todos.ts', line: 2, column: 15 } });
  });

  describe('stop the build when one is bundled as itself', () => {
    // A hard link has a real path of its own, so the plugin does not know it.
    async function bundleLinked(page: string, action = ACTION): Promise<string> {
      const root = project({ 'src/actions/todos.ts': action, 'src/lib/keep.ts': '', 'src/pages/index.tsx': page });
      linkSync(join(root, 'src', 'actions', 'todos.ts'), join(root, 'src', 'lib', 'copy.ts'));
      return bundle(root);
    }

    it.each([
      ['a plain import', `import { add } from '../lib/copy';\nadd('milk');`, '../lib/copy'],
      ['an import with a query', `import { add } from '../lib/copy.ts?v=1';\nadd('milk');`, '../lib/copy.ts?v=1'],
    ])('by %s', async (_kind, page, specifier) => {
      await expect(bundleLinked(page)).rejects.toThrow(
        '[vura] src/actions/todos.ts is server code, but its source is in the browser bundle of src/pages/index.tsx: ' +
        `src/pages/index.tsx imports it as "${specifier}". Import the action by its relative path, ` +
        'so the page gets a fetch stub in its place.',
      );
    });

    it('as a copy, which is how a package manager can install the folder', async () => {
      const root = project({ 'node_modules/@shop/actions/todos.ts': ACTION, 'src/pages/index.tsx': `import { add } from '@shop/actions/todos';\nadd('milk');` });
      await expect(bundle(root)).rejects.toThrow('src/actions/todos.ts is server code, but its source is in the browser bundle of src/pages/index.tsx: src/pages/index.tsx imports it as "@shop/actions/todos"');
    });

    it('but not for a copy of what is no action', async () => {
      const limits = `export const MAX = 'ordinary-limit';`;
      const root = project({ 'src/actions/limits.ts': limits, 'src/lib/limits.ts': limits, 'src/pages/index.tsx': `import { MAX } from '../lib/limits';\nconsole.log(MAX);` });
      expect(await bundle(root)).toContain('ordinary-limit');
    });

    it('for an enum, whose values esbuild copies without listing the file', async () => {
      await expect(bundleLinked(`import { Key } from '../lib/copy';\nconsole.log(Key.Main);`, `export enum Key { Main = '${CANARY}' }`))
        .rejects.toThrow('src/pages/index.tsx imports it as "../lib/copy"');
    });

    it('and at an ordinary file that a pattern reaches through a link in the folder', async () => {
      const root = project({ 'src/lib/limits.ts': `export const MAX = 5;`, 'src/pages/index.tsx': 'import(`../actions/${location.hash}.ts`);' });
      symlinkSync(join('..', 'lib', 'limits.ts'), join(root, 'src', 'actions', 'limits.ts'));
      await expect(bundle(root)).rejects.toThrow('[vura] The browser code of a page uses src/actions/limits.ts.');
    });

    it('by a pattern, which esbuild lists without the files it matched', async () => {
      await expect(bundleLinked('import(`../lib/${location.hash}.ts`);'))
        .rejects.toThrow('[vura] src/actions/todos.ts is server code, but its source is in the browser bundle. Import');
    });
  });
});
