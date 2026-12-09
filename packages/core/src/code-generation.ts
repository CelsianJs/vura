/**
 * Finds what a Worker refuses to run inside a request: code generated from
 * strings (`eval`, the `Function` constructor) and WebAssembly compiled from
 * bytes. workerd allows both while a module loads (`allow_eval_during_startup`,
 * on from compatibility date 2025-06-01) and refuses them once a request runs,
 * which answers 500. So a use counts only where a request can reach it: inside
 * a function. A use at a module's top level runs at startup and is fine, and so
 * is a feature check: a call with only string-literal arguments, in a `try`
 * whose `catch` throws nothing, as `try { new Function('') } catch {}` is.
 *
 * It reads the bundle's syntax tree, so strings, comments, property names and
 * methods named `eval` do not count. It sees the forms code generation takes in
 * practice: `eval(...)`, `(0, eval)(...)`, `Function(...)`, `new Function`,
 * `new globalThis.Function`, `const C = Function`, and `WebAssembly.compile`,
 * `compileStreaming`, `instantiate`, `instantiateStreaming` and `Module`. It
 * cannot follow every alias: `Object.getPrototypeOf(async () => {}).constructor`
 * or a constructor passed in from elsewhere goes unseen. A page whose code
 * generation it misses can say `compute: { class: 'dedicated' }`, and a page it
 * flags wrongly can say `compute: { class: 'function' }`.
 *
 * Code a module runs on first `require()` or `import()` from inside a function
 * counts as startup here, though a request can be what runs it.
 */

interface Node {
  type: string;
  start?: number | null;
  [key: string]: unknown;
}

interface ParsedFile {
  program: Node;
  comments?: Array<{ type: string; value: string; start: number }>;
}

/** A use a request can reach, and the input file it came from, when the bundle says. */
export interface CodeGenerationUse {
  file: string | null;
  use: string;
}

const FROM_STRINGS = new Set(['eval', 'Function']);
const GLOBAL_OBJECTS = new Set(['globalThis', 'self', 'window', 'global']);
const WASM_FROM_BYTES = new Set(['compile', 'compileStreaming', 'instantiate', 'instantiateStreaming', 'Module']);
const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'ObjectMethod', 'ClassMethod', 'ClassPrivateMethod']);
const FIELDS = new Set(['ClassProperty', 'ClassPrivateProperty', 'ClassAccessorProperty']);
const CALLS = new Set(['CallExpression', 'NewExpression', 'OptionalCallExpression']);
const NOT_CHILDREN = new Set(['type', 'start', 'end', 'loc', 'range', 'extra', 'leadingComments', 'trailingComments', 'innerComments']);
/** esbuild's wrappers for a CommonJS module and a lazily initialised ES module: the function inside holds that module's top level. */
const MODULE_WRAPPER = /^__(?:commonJS|esm)\d*$/;
/**
 * Inputs whose code generation never runs in a Worker. zod 4 compiles schemas
 * with `new Function` only when its `allowsEval` probe passes, and the probe
 * answers false when `navigator.userAgent` contains "Cloudflare", as workerd's
 * does. Its `const F = Function` would otherwise send every page importing zod
 * to the hot server.
 */
const NEVER_ON_WORKERS = /(?:^|\/)node_modules\/zod\//;

const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && typeof (value as Node).type === 'string';
const isIdentifier = (node: unknown, names: Set<string>): node is Node & { name: string } =>
  isNode(node) && node.type === 'Identifier' && names.has(node.name as string);
const isMember = (node: Node) => node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression';

async function parseModule(code: string, plugins: string[] = []): Promise<ParsedFile> {
  const { parse } = await import('@babel/parser') as unknown as { parse(code: string, options: object): ParsedFile };
  return parse(code, { sourceType: 'module', allowReturnOutsideFunction: true, errorRecovery: true, plugins });
}

/**
 * Visit every node under `root`, parents before children. Each node's parent
 * and field are in the returned map by the time it is visited. `visit`
 * returning false skips that node's children.
 */
function walk(root: Node, visit: (node: Node, parent: Node | undefined, key: string) => boolean | void): Map<Node, [Node, string]> {
  const parents = new Map<Node, [Node, string]>();
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const [parent, key] = parents.get(node) ?? [undefined, ''];
    if (visit(node, parent, key) === false) continue;
    for (const [field, value] of Object.entries(node)) {
      if (NOT_CHILDREN.has(field)) continue;
      for (const child of Array.isArray(value) ? value : [value]) {
        if (!isNode(child)) continue;
        parents.set(child, [node, field]);
        stack.push(child);
      }
    }
  }
  return parents;
}

/** `x.name` or `x['name']`: the name, else null. */
function propertyName(node: Node): string | null {
  if (!isMember(node)) return null;
  const property = node.property as Node;
  if (!node.computed && property.type === 'Identifier') return property.name as string;
  return node.computed && property.type === 'StringLiteral' ? property.value as string : null;
}

/** Whether an identifier in this field names something (a property, a declaration, a label) rather than reading a binding. */
function isName(parent: Node, key: string): boolean {
  if (key === 'property' || key === 'key') return !parent.computed;
  return ['id', 'params', 'label', 'local', 'imported', 'exported', 'meta'].includes(key) || (key === 'param' && parent.type === 'CatchClause');
}

/** The global this node reads, such as `eval` or `WebAssembly.compile`, when it is one a Worker refuses after startup. */
function useOf(node: Node, parent: Node | undefined, key: string): string | null {
  if (isIdentifier(node, FROM_STRINGS)) return parent && isName(parent, key) ? null : node.name;
  const name = propertyName(node);
  if (!name) return null;
  const object = node.object as Node;
  if (FROM_STRINGS.has(name) && isIdentifier(object, GLOBAL_OBJECTS)) return `${object.name}.${name}`;
  const wasm = isIdentifier(object, new Set(['WebAssembly'])) || (propertyName(object) === 'WebAssembly' && isIdentifier(object.object, GLOBAL_OBJECTS));
  return wasm && WASM_FROM_BYTES.has(name) ? `WebAssembly.${name}` : null;
}

/** Reads that generate nothing: `typeof eval`, `x instanceof WebAssembly.Module`, `Function.prototype`, an assignment target. */
function harmless(use: string, parent: Node | undefined, key: string): boolean {
  if (!parent) return false;
  if (parent.type === 'UnaryExpression' && parent.operator === 'typeof') return true;
  if (parent.type === 'BinaryExpression' && parent.operator === 'instanceof' && key === 'right') return true;
  if (parent.type === 'AssignmentExpression' && key === 'left') return true;
  return key === 'object' && use.endsWith('Function') && propertyName(parent) === 'prototype';
}

/** Whether a node, outside any function nested in it, throws. A catch that does rethrows the refusal rather than handle it. */
function throws(root: Node): boolean {
  let found = false;
  walk(root, node => {
    if (node.type === 'ThrowStatement') found = true;
    return !found && (node === root || !FUNCTIONS.has(node.type));
  });
  return found;
}

/**
 * The uses of code generation in an esbuild bundle that a request can reach,
 * each with the input it came from: the file an esbuild wrapper names, or else
 * the `// path` comment esbuild writes before each module's code. `inputs` are
 * the bundle's input paths, as its metafile lists them.
 */
export async function requestTimeCodeGeneration(code: string, inputs: ReadonlySet<string>): Promise<CodeGenerationUse[]> {
  if (!/\b(?:eval|Function|WebAssembly)\b/.test(code)) return [];
  const file = await parseModule(code);
  const markers = (file.comments ?? [])
    .filter(comment => comment.type === 'CommentLine' && inputs.has(comment.value.trim()))
    .map(comment => ({ start: comment.start, file: comment.value.trim() }));
  const found: Array<{ node: Node; use: string }> = [];
  const parents = walk(file.program, (node, parent, key) => {
    const use = useOf(node, parent, key);
    if (use && !harmless(use, parent, key)) found.push({ node, use });
  });

  /** The file whose top level this function holds, when it is an esbuild module wrapper: `__commonJS({ "path"(exports, module) { ... } })`. */
  const wrapped = (fn: Node): string | null => {
    const property = fn.type === 'ObjectMethod' ? fn : parents.get(fn)?.[0];
    const object = property && parents.get(property)?.[0];
    const call = object?.type === 'ObjectExpression' ? parents.get(object) : undefined;
    const callee = call?.[0].callee as Node | undefined;
    if (!call || call[1] !== 'arguments' || callee?.type !== 'Identifier' || !MODULE_WRAPPER.test(callee.name as string)) return null;
    const key = property!.key as Node | undefined;
    return key?.type === 'StringLiteral' ? key.value as string : null;
  };
  /** `new Function('')`, `eval('1')`: called directly, with nothing but string literals. */
  const probe = (node: Node): boolean => {
    const [call, key] = parents.get(node) ?? [undefined, ''];
    return call !== undefined && CALLS.has(call.type) && key === 'callee' && (call.arguments as Node[]).every(arg =>
      arg.type === 'StringLiteral' || (arg.type === 'TemplateLiteral' && (arg.expressions as Node[]).length === 0));
  };
  /** Whether a request can reach this node: inside a function or an instance field, and not a feature check a catch handles. */
  const perRequest = (node: Node): boolean => {
    const checked = probe(node);
    for (let entry = parents.get(node); entry; entry = parents.get(entry[0])) {
      const [parent, key] = entry;
      if (checked && parent.type === 'TryStatement' && key === 'block' && parent.handler && !throws(parent.handler as Node)) return false;
      if (FUNCTIONS.has(parent.type)) return wrapped(parent) === null;
      if (FIELDS.has(parent.type) && key === 'value' && !parent.static) return true;
    }
    return false;
  };
  const fileOf = (node: Node): string | null => {
    for (let entry = parents.get(node); entry; entry = parents.get(entry[0])) {
      const name = FUNCTIONS.has(entry[0].type) ? wrapped(entry[0]) : null;
      if (name) return name;
    }
    let from: string | null = null;
    for (const marker of markers) {
      if (marker.start > (node.start ?? 0)) break;
      from = marker.file;
    }
    return from;
  };

  const uses = new Map<string, CodeGenerationUse>();
  for (const { node, use } of found) {
    if (!perRequest(node)) continue;
    const from = fileOf(node);
    if (from !== null && NEVER_ON_WORKERS.test(from)) continue;
    uses.set(`${from}\0${use}`, { file: from, use });
  }
  return [...uses.values()];
}

/**
 * Whether a module reads its top-level binding `name` nowhere but where it is
 * declared, so other modules see the literal it was declared with. Any other
 * read, such as `config.matcher.push(...)` or `Object.assign(config, ...)`, or
 * source that does not parse, answers false.
 */
export async function onlyDeclared(source: string, name: string, filePath: string): Promise<boolean> {
  const plugins = /\.[mc]?tsx?$/.test(filePath) ? (filePath.endsWith('x') ? ['typescript', 'jsx'] : ['typescript']) : ['jsx'];
  try {
    let read = false;
    walk((await parseModule(source, plugins)).program, (node, parent, key) => {
      if (node.type === 'Identifier' && node.name === name && !(parent && isName(parent, key))) read = true;
      return !read;
    });
    return !read;
  } catch {
    return false;
  }
}
