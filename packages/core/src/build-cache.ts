/**
 * Content-addressed incremental build cache under `.vura/cache/build`.
 * Verifies project inputs by SHA-256 (and node_modules by stat metadata) before
 * restoring with CoW reflink copies (COPYFILE_FICLONE). Best-effort fallback.
 */

import { createHash } from 'node:crypto';
import { constants as fsConstants, existsSync, statSync } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VuraConfig } from './config.js';
import type { PrecompressCache } from './precompress.js';

const CACHE_SCHEMA = 'v1';
const PRECOMPRESS_SCHEMA = 'v1-br-q9-lg16-gz9';
const CORE_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_META_FILES = [
  'package.json', 'tsconfig.json', 'jsconfig.json',
  'pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock',
  'vura.config.ts', 'vura.config.mts', 'vura.config.js', 'vura.config.mjs', 'vura.config.cjs',
];
const SKIP_TREE_DIRS = new Set(['node_modules', 'dist', '.vura', '.git']);

async function projectFileTreeSig(root: string): Promise<string> {
  const files: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (SKIP_TREE_DIRS.has(e.name) || e.name.startsWith('.vura-build-')) continue;
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(join(dir, e.name), rel);
      else if (e.isFile() || e.isSymbolicLink()) files.push(rel);
    }
  };
  await walk(root, '');
  files.sort();
  return sha256(files.join('\0'));
}

interface StageManifest<M = unknown> {
  key: string;
  inputs: Record<string, string>;
  outputs: string[];
  workerDigests?: Record<string, string>;
  meta?: M;
}

export interface BuildCacheOptions {
  esbuildVersion: string;
  jsxImportSource: string;
  whatVersion?: string | null;
  config: VuraConfig;
  publicVariantsDir?: string;
}

export interface BuildCache {
  readonly enabled: boolean;
  readonly envKey: string;
  readonly precompress: PrecompressCache;
  tryRestoreStage<M = undefined>(stage: string, stageKey: string, targetDir: string, outDir: string): Promise<{ meta: M; outputs: string[] } | null>;
  saveStage<M = undefined>(stage: string, stageKey: string, metafileInputs: Iterable<string>, targetDir: string, outDir: string, outputRelPaths: string[], meta?: M): Promise<void>;
  flush(): Promise<void>;
}

const isNodeModulesPath = (p: string): boolean => p.includes('/node_modules/') || p.includes('\\node_modules\\');

const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

function isVirtualInput(key: string): boolean {
  if (key.includes('__vura-client-entry__.js')) return true;
  // esbuild namespaces precede any separator; Windows drive letters do not count.
  return /^[^:/\\]+:/.test(key) && !/^[A-Za-z]:[\\/]/.test(key);
}

async function runBounded<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  }));
}

async function cloneFile(src: string, dst: string, dirs: Map<string, Promise<unknown>>): Promise<void> {
  const dir = dirname(dst);
  if (!dirs.has(dir)) dirs.set(dir, mkdir(dir, { recursive: true }));
  await dirs.get(dir);
  await copyFile(src, dst, fsConstants.COPYFILE_FICLONE);
}

function configSnapshot(c: VuraConfig) {
  const cdn = c.cache?.cdn;
  return {
    root: c.root, pages: c.pages, api: c.api, build: c.build, security: c.security, static: c.static,
    cache: c.cache && {
      store: c.cache.store, dir: c.cache.dir, maxEntries: c.cache.maxEntries,
      cdn: cdn && { provider: cdn.provider, zoneId: 'zoneId' in cdn ? cdn.zoneId : null, serviceId: 'serviceId' in cdn ? cdn.serviceId : null },
    },
    adapter: c.adapter?.name ?? null,
  };
}

export async function createBuildCache(projectRoot: string, options: BuildCacheOptions): Promise<BuildCache> {
  const disabled = process.env.VURA_NO_CACHE === '1';
  const cacheDir = join(projectRoot, '.vura', 'cache', 'build');
  const fileHashes = new Map<string, Promise<string | null>>();
  const hashFile = (absPath: string): Promise<string | null> => {
    let p = fileHashes.get(absPath);
    if (!p) {
      p = isNodeModulesPath(absPath)
        ? stat(absPath, { bigint: true }).then((s) => `s:${s.size}:${s.mtimeNs}:${s.ino}`, () => null)
        : readFile(absPath).then((b) => sha256(b), () => null);
      fileHashes.set(absPath, p);
    }
    return p;
  };

  const coreSig = ['build.js', 'node-builtins.js', 'actions-build.js', 'runtime-shim.js', 'precompress.js', 'static-render.js', 'build.ts']
    .map((n) => { try { const s = statSync(join(CORE_DIR, n)); return `${n}:${s.size}:${Math.trunc(s.mtimeMs)}`; } catch { return ''; } })
    .join('|');
  const [rootMeta, treeSig] = await Promise.all([
    Promise.all(ROOT_META_FILES.map(async (f) => {
      const p = join(projectRoot, f);
      return existsSync(p) ? `${f}:${(await hashFile(p)) ?? ''}` : '';
    })),
    projectFileTreeSig(projectRoot),
  ]);
  const envKey = hashKey([
    CACHE_SCHEMA, projectRoot, process.versions.node, options.esbuildVersion,
    options.jsxImportSource, options.whatVersion, options.publicVariantsDir,
    coreSig, JSON.stringify(configSnapshot(options.config)), rootMeta.join('|'), treeSig,
  ]);

  const precompress = createPrecompressCache(join(cacheDir, 'precompress'), disabled);

  const pendingSaves: Promise<void>[] = [];
  const normInput = (rawKey: string, outDir: string): string => {
    const abs = resolve(projectRoot, rawKey);
    const outPrefix = outDir.endsWith(sep) ? outDir : outDir + sep;
    return abs.startsWith(outPrefix) ? '@out/' + relative(outDir, abs).split(sep).join('/') : abs;
  };
  const resolveInput = (stored: string, outDir: string) => stored.startsWith('@out/') ? join(outDir, stored.slice(5)) : stored;

  return {
    enabled: !disabled, envKey, precompress,
    async tryRestoreStage<M = undefined>(stage: string, stageKey: string, targetDir: string, outDir: string) {
      if (disabled) return null;
      let record: StageManifest<M>;
      try { record = JSON.parse(await readFile(join(cacheDir, `${stage}.json`), 'utf8')) as StageManifest<M>; } catch { return null; }
      if (!record || record.key !== stageKey || !Array.isArray(record.outputs) || !record.inputs) return null;
      const digests = stage === 'platform-functions' ? record.workerDigests : undefined;
      if (stage === 'platform-functions' && (!digests || Object.keys(digests).length !== record.outputs.length ||
        new Set(record.outputs).size !== record.outputs.length || record.outputs.some(rel =>
          !Object.hasOwn(digests, rel) || !/^[^./\\][^/\\]*\/(index|middleware)\.js$/.test(rel)))) return null;

      let matched = true;
      await runBounded(Object.entries(record.inputs), 32, async ([stored, expected]) => {
        if (matched && (await hashFile(resolveInput(stored, outDir))) !== expected) matched = false;
      });
      if (!matched) return null;

      const stageDir = join(cacheDir, stage);
      const dirs = new Map<string, Promise<unknown>>();
      const copied: string[] = [];
      // Drain all copies before cleanup so a late clone cannot race a rebuild.
      await runBounded(record.outputs, 32, async (rel) => {
        if (!matched) return;
        try {
          const src = join(stageDir, rel);
          const dst = join(targetDir, rel);
          if (digests) {
            const file = await lstat(src);
            if (!file.isFile() || !file.size) { matched = false; return; }
          }
          await cloneFile(src, dst, dirs);
          copied.push(dst);
          if (digests && sha256(await readFile(dst)) !== digests[rel]) matched = false;
        } catch { matched = false; }
      });
      if (!matched) {
        await runBounded(copied, 32, (dst) => rm(dst, { force: true }).catch(() => {}));
        return null;
      }
      return { meta: record.meta as M, outputs: record.outputs };
    },

    async saveStage<M = undefined>(stage: string, stageKey: string, metafileInputs: Iterable<string>, targetDir: string, outDir: string, outputRelPaths: string[], meta?: M) {
      if (disabled) return;
      const task = (async () => {
        try {
          const inputs: Record<string, string> = {};
          let ok = true;
          await runBounded([...metafileInputs].filter((k) => !isVirtualInput(k)), 32, async (rawKey) => {
            if (!ok) return;
            const stored = normInput(rawKey, outDir);
            const h = await hashFile(resolveInput(stored, outDir));
            if (!h) { ok = false; return; }
            inputs[stored] = h;
          });
          if (!ok) return;

          const stamp = `${process.pid}-${Date.now()}`;
          const tmpStage = join(cacheDir, `.${stage}.tmp-${stamp}`);
          await mkdir(tmpStage, { recursive: true });
          const dirs = new Map<string, Promise<unknown>>();
          const workerDigests: Record<string, string> | undefined = stage === 'platform-functions' ? {} : undefined;
          await runBounded(outputRelPaths, 32, async (rel) => {
            const file = join(tmpStage, rel);
            await cloneFile(join(targetDir, rel), file, dirs);
            if (workerDigests) workerDigests[rel] = sha256(await readFile(file));
          });
          const stageDir = join(cacheDir, stage);
          await rm(stageDir, { recursive: true, force: true });
          await rename(tmpStage, stageDir);

          const manifestPath = join(cacheDir, `${stage}.json`);
          const tmpManifest = `${manifestPath}.tmp-${stamp}`;
          await writeFile(tmpManifest, JSON.stringify({ key: stageKey, inputs, outputs: outputRelPaths, workerDigests, meta } satisfies StageManifest<M>));
          await rename(tmpManifest, manifestPath);
        } catch { /* best-effort */ }
      })();
      pendingSaves.push(task);
      return task;
    },

    async flush() {
      await Promise.allSettled(pendingSaves);
      await precompress.flush();
    },
  };
}

function createPrecompressCache(dir: string, disabled: boolean): PrecompressCache {
  if (disabled) return { async restore() { return null; }, async store() {}, async flush() {} };

  type EntryMap = Record<string, { br?: boolean; gzip?: boolean }>;
  let loaded: Promise<EntryMap> | null = null;
  const nextEntries: EntryMap = {};
  const touched = new Set<string>();
  const dirs = new Map<string, Promise<unknown>>();
  let used = false;
  let dirty = false;

  const loadIndex = (): Promise<EntryMap> => (loaded ??= readFile(join(dir, 'index.json'), 'utf8')
    .then((raw): EntryMap => {
      const p = JSON.parse(raw) as { schema?: string; entries?: EntryMap };
      return p?.schema === PRECOMPRESS_SCHEMA && p.entries ? p.entries : {};
    })
    .catch((): EntryMap => ({})));

  return {
    async restore(srcHash, encoding, targetPath) {
      used = true;
      const flag = (await loadIndex())[srcHash]?.[encoding];
      if (flag === undefined) return null;
      const next = (nextEntries[srcHash] ??= {});
      if (!flag) { next[encoding] = false; return 'uncompressible'; }
      const fileName = `${srcHash}.${encoding}`;
      const tmp = `${targetPath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        await cloneFile(join(dir, fileName), tmp, dirs);
        await rename(tmp, targetPath);
        touched.add(fileName);
        next[encoding] = true;
        return 'restored';
      } catch {
        await rm(tmp, { force: true }).catch(() => {});
        return null;
      }
    },

    async store(srcHash, encoding, writtenPath) {
      used = true;
      dirty = true;
      const next = (nextEntries[srcHash] ??= {});
      if (writtenPath === null) { next[encoding] = false; return; }
      const fileName = `${srcHash}.${encoding}`;
      if (touched.has(fileName)) { next[encoding] = true; return; }
      touched.add(fileName);
      try {
        const tmp = join(dir, `.${fileName}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
        await cloneFile(writtenPath, tmp, dirs);
        await rename(tmp, join(dir, fileName));
        next[encoding] = true;
      } catch {
        touched.delete(fileName);
      }
    },

    async flush() {
      if (!used) return;
      try {
        const prev = await loadIndex();
        if (!dirty && Object.keys(nextEntries).length === Object.keys(prev).length) return;
        await mkdir(dir, { recursive: true });
        const tmp = join(dir, `index.json.tmp-${process.pid}-${Date.now()}`);
        await writeFile(tmp, JSON.stringify({ schema: PRECOMPRESS_SCHEMA, entries: nextEntries }));
        await rename(tmp, join(dir, 'index.json'));
        const files = await readdir(dir);
        const stale = files.filter((f) => f !== 'index.json' && !f.startsWith('index.json.tmp-') && !touched.has(f));
        await runBounded(stale, 32, (f) => rm(join(dir, f), { force: true }));
      } catch { /* best-effort */ }
    },
  };
}

export function hashKey(parts: readonly (string | number | boolean | null | undefined)[]): string {
  const h = createHash('sha256');
  for (const p of parts) h.update(String(p ?? '')).update('\0');
  return h.digest('hex');
}
