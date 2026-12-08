#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

const LIBRARY_PACKAGE_RE = /^packages\/(core|contract|compiler|vite-plugin|adapter-[^/]+)\/src\//;
const PROCESS_EXIT_ALLOWLIST = new Set(['packages/core/src/runtime/server.ts']);
const ANY_ALLOWLIST = new Map([
  ['packages/core/src/runtime/actions.ts', new Set(['ActionFn'])],
]);

function lineOf(sourceFile, pos) {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

/** Collect every comment slice from a TS file via the TypeScript scanner (ignores strings/regexes). */
function extractComments(sourceText) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, sourceText);
  const comments = [];
  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
      comments.push({ pos: scanner.getTokenPos(), text: scanner.getTokenText() });
    }
    token = scanner.scan();
  }
  return comments;
}

function enclosingDeclarationName(node) {
  let cur = node.parent;
  while (cur) {
    if (
      (ts.isTypeAliasDeclaration(cur) || ts.isInterfaceDeclaration(cur) || ts.isFunctionDeclaration(cur) || ts.isVariableDeclaration(cur))
      && cur.name
      && ts.isIdentifier(cur.name)
    ) {
      return cur.name.text;
    }
    cur = cur.parent;
  }
  return null;
}

export function lintTypeScriptSource(relPath, sourceText) {
  const normalized = relPath.replace(/\\/g, '/');
  const failures = [];
  const sourceFile = ts.createSourceFile(normalized, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  for (const comment of extractComments(sourceText)) {
    if (/@ts-ignore\b/.test(comment.text)) {
      failures.push(`${normalized}:${lineOf(sourceFile, comment.pos)}: forbidden @ts-ignore directive (use proper types or @ts-expect-error with rationale)`);
    }
    if (/@ts-nocheck\b/.test(comment.text)) {
      failures.push(`${normalized}:${lineOf(sourceFile, comment.pos)}: forbidden @ts-nocheck directive`);
    }
  }

  const isLibrary = LIBRARY_PACKAGE_RE.test(normalized);
  const allowExit = PROCESS_EXIT_ALLOWLIST.has(normalized);
  const allowedAnyDecls = ANY_ALLOWLIST.get(normalized);

  function visit(node) {
    if (node.kind === ts.SyntaxKind.DebuggerStatement) {
      failures.push(`${normalized}:${lineOf(sourceFile, node.getStart(sourceFile))}: forbidden debugger statement`);
    }

    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const declName = enclosingDeclarationName(node);
      if (!declName || !allowedAnyDecls?.has(declName)) {
        failures.push(`${normalized}:${lineOf(sourceFile, node.getStart(sourceFile))}: forbidden explicit 'any' type annotation`);
      }
    }

    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === 'eval') {
        failures.push(`${normalized}:${lineOf(sourceFile, node.getStart(sourceFile))}: forbidden eval() call`);
      }
      if (
        isLibrary
        && !allowExit
        && ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression)
        && node.expression.expression.text === 'process'
        && node.expression.name.text === 'exit'
      ) {
        failures.push(`${normalized}:${lineOf(sourceFile, node.getStart(sourceFile))}: library package must throw an Error instead of calling process.exit()`);
      }
    }

    if (ts.isNewExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === 'Function') {
        failures.push(`${normalized}:${lineOf(sourceFile, node.getStart(sourceFile))}: forbidden new Function() constructor`);
      }
      if (ts.isIdentifier(node.expression) && node.expression.text === 'URL' && (node.arguments?.length ?? 0) >= 2) {
        const firstArgText = node.arguments[0].getText(sourceFile);
        const secondArgText = node.arguments[1].getText(sourceFile);
        if (/\b(?:req|nodeReq)\.url\b/.test(firstArgText) && /\bheaders\.host\b/.test(secondArgText)) {
          failures.push(`${normalized}:${lineOf(sourceFile, node.getStart(sourceFile))}: unguarded new URL(req.url, host); use parseIncomingUrl() from @celsian/vura-core`);
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return failures;
}

export function lintTsConfig(relPath, parsed) {
  const normalized = relPath.replace(/\\/g, '/');
  const failures = [];
  const opts = parsed?.compilerOptions ?? {};
  for (const flag of ['strict', 'noImplicitAny', 'noUnusedLocals']) {
    if (opts[flag] === false) {
      failures.push(`${normalized}: compilerOptions.${flag} must not be false`);
    }
  }
  return failures;
}

export function lintRustSource(relPath, sourceText) {
  const normalized = relPath.replace(/\\/g, '/');
  const failures = [];
  const lines = sourceText.split('\n');
  lines.forEach((line, index) => {
    const code = line.replace(/\/\/.*$/, '');
    if (/\.(unwrap|expect)\s*\(/.test(code)) {
      failures.push(`${normalized}:${index + 1}: forbidden .unwrap()/.expect() in Rust source`);
    }
    if (/\bunsafe\s*\{|\bunsafe\s+fn\b/.test(code)) {
      failures.push(`${normalized}:${index + 1}: forbidden unsafe block/fn in Rust source`);
    }
  });
  return failures;
}

function resolveRelativeImport(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const raw = resolve(dirname(fromFile), specifier);
  const candidates = [];
  if (raw.endsWith('.js')) {
    candidates.push(raw.slice(0, -3) + '.ts', raw.slice(0, -3) + '.tsx', raw);
  } else {
    candidates.push(raw, `${raw}.ts`, `${raw}.tsx`, join(raw, 'index.ts'));
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export async function findCircularImports(rootDir, files) {
  const graph = new Map();
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    const deps = [];
    for (const stmt of sourceFile.statements) {
      let spec = null;
      if (ts.isImportDeclaration(stmt) && !stmt.importClause?.isTypeOnly && ts.isStringLiteral(stmt.moduleSpecifier)) {
        spec = stmt.moduleSpecifier.text;
      } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        spec = stmt.moduleSpecifier.text;
      }
      if (!spec) continue;
      const resolved = resolveRelativeImport(file, spec);
      if (resolved) deps.push(resolved);
    }
    graph.set(file, deps);
  }

  const state = new Map(); // 0=unvisited, 1=visiting, 2=visited
  const stack = [];
  const cycles = [];

  function dfs(node) {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const nextState = state.get(next) ?? 0;
      if (nextState === 1) {
        const start = stack.indexOf(next);
        const cycle = [...stack.slice(start), next].map((p) => relative(rootDir, p).replace(/\\/g, '/'));
        cycles.push(`circular import: ${cycle.join(' -> ')}`);
      } else if (nextState === 0 && graph.has(next)) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  }

  for (const file of graph.keys()) {
    if ((state.get(file) ?? 0) === 0) dfs(file);
  }
  return cycles;
}

async function collectFiles(dir, predicate) {
  const out = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectFiles(full, predicate)));
    } else if (entry.isFile() && predicate(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

export async function runAstLint(rootDir) {
  const failures = [];
  const packagesDir = join(rootDir, 'packages');
  const pkgEntries = await readdir(packagesDir, { withFileTypes: true });
  const allTsFiles = [];

  for (const pkg of pkgEntries) {
    if (!pkg.isDirectory()) continue;
    const pkgDir = join(packagesDir, pkg.name);

    const tsconfigPath = join(pkgDir, 'tsconfig.json');
    if (existsSync(tsconfigPath)) {
      const parsed = JSON.parse(await readFile(tsconfigPath, 'utf8'));
      failures.push(...lintTsConfig(relative(rootDir, tsconfigPath), parsed));
    }

    const srcDir = join(pkgDir, 'src');
    const tsFiles = await collectFiles(srcDir, (name) => name.endsWith('.ts') && !name.endsWith('.d.ts'));
    for (const file of tsFiles) {
      allTsFiles.push(file);
      const text = await readFile(file, 'utf8');
      failures.push(...lintTypeScriptSource(relative(rootDir, file), text));
    }

    const rsFiles = await collectFiles(srcDir, (name) => name.endsWith('.rs'));
    for (const file of rsFiles) {
      const text = await readFile(file, 'utf8');
      failures.push(...lintRustSource(relative(rootDir, file), text));
    }
  }

  failures.push(...(await findCircularImports(rootDir, allTsFiles)));
  return failures;
}
