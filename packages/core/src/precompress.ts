/**
 * Build-time compression for the Node server. Brotli quality 9 avoids the
 * cost of quality 11 (0.4 s vs 6 s of CPU in a 300-page build).
 */

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';

/** Extensions worth compressing. Images, fonts and media are compressed already. */
export const COMPRESSIBLE_EXTENSIONS = /* @__PURE__ */ new Set(['.html', '.css', '.js', '.mjs', '.json', '.txt', '.xml', '.svg', '.map', '.webmanifest']);

/** Files smaller than this are sent as they are: the saving is below one packet. */
export const PRECOMPRESS_MIN_BYTES = 1024;

/** Cap Brotli window at 64 KiB (2^16) so libbrotli uses its compact hasher (~0.5 MiB vs ~32 MiB per encoder). */
export const PRECOMPRESS_BROTLI_MAX_LGWIN = 16;

export function brotliPrecompressParams(size: number): Record<number, number> {
  const lgwin = Math.min(PRECOMPRESS_BROTLI_MAX_LGWIN, Math.max(10, Math.ceil(Math.log2(size + 16))));
  return {
    [zlibConstants.BROTLI_PARAM_QUALITY]: 9,
    [zlibConstants.BROTLI_PARAM_LGWIN]: lgwin,
    [zlibConstants.BROTLI_PARAM_SIZE_HINT]: size,
  };
}

/** The precompressed copies the server knows, best first. */
export const PRECOMPRESSED_ENCODINGS = [
  { encoding: 'br', suffix: '.br' },
  { encoding: 'gzip', suffix: '.gz' },
] as const;

async function listFiles(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return []; // no such directory: nothing to compress
  }
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(full)));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

export interface PrecompressCache {
  restore(srcHash: string, encoding: 'br' | 'gzip', targetPath: string): Promise<'restored' | 'uncompressible' | null>;
  store(srcHash: string, encoding: 'br' | 'gzip', writtenPath: string | null): Promise<void>;
  flush(): Promise<void>;
}

/**
 * Return the number of smaller copies written. Remove stale copies for files
 * that no longer qualify. Use a separate variants directory for authored
 * assets so generated copies cannot overwrite downloadable archives.
 */
export async function precompressStaticAssets(
  dirs: (string | { dir: string; variantsDir: string })[],
  cache?: PrecompressCache,
): Promise<number> {
  const brotliAsync = promisify(brotliCompress);
  const gzipAsync = promisify(gzip);
  const sources = (await Promise.all(dirs.map(async entry => {
    const dir = typeof entry === 'string' ? entry : entry.dir;
    const files = await listFiles(dir);
    return files.filter(file => COMPRESSIBLE_EXTENSIONS.has(extname(file).toLowerCase()))
      .map(file => ({ file, dir, variantsDir: typeof entry === 'string' ? undefined : entry.variantsDir }));
  }))).flat();
  let written = 0;
  const madeDirs = new Set<string>();
  const ensureDir = async (dir: string) => {
    if (madeDirs.has(dir)) return;
    await mkdir(dir, { recursive: true });
    madeDirs.add(dir);
  };
  // Limit concurrent native Brotli/gzip encoders to 4 (libuv default pool) so
  // encoder memory stays bounded, while allowing up to 16 workers for fast
  // I/O and cache restores.
  let activeEncoders = 0;
  const encoderWaiters: Array<() => void> = [];
  const withEncoderSlot = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (activeEncoders >= 4) await new Promise<void>((r) => encoderWaiters.push(r));
    activeEncoders++;
    try {
      return await fn();
    } finally {
      activeEncoders--;
      encoderWaiters.shift()?.();
    }
  };
  const compressOne = async ({ file, dir, variantsDir }: (typeof sources)[number]) => {
    const size = (await stat(file)).size;
    const contents = size >= PRECOMPRESS_MIN_BYTES ? await readFile(file) : null;
    const srcHash = contents && cache ? createHash('sha256').update(contents).digest('hex') : null;
    for (const { encoding, suffix } of PRECOMPRESSED_ENCODINGS) {
      const target = variantsDir ? join(variantsDir, encoding, relative(dir, file)) : file + suffix;
      if (srcHash && cache) {
        const hit = await cache.restore(srcHash, encoding, target);
        if (hit === 'restored') { written++; continue; }
        if (hit === 'uncompressible') { await rm(target, { force: true }); continue; }
      }
      const compressed = contents === null
        ? null
        : await withEncoderSlot(() => encoding === 'br'
          ? brotliAsync(contents, { params: brotliPrecompressParams(contents.length) })
          : gzipAsync(contents, { level: zlibConstants.Z_BEST_COMPRESSION }));
      if (compressed && compressed.length < size) {
        if (variantsDir) await ensureDir(dirname(target));
        const tmp = `${target}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
        try {
          await writeFile(tmp, compressed);
          await rename(tmp, target);
        } catch (err) {
          await rm(tmp, { force: true }).catch(() => {});
          throw err;
        }
        if (srcHash && cache) await cache.store(srcHash, encoding, target);
        written++;
      } else {
        await rm(target, { force: true });
        if (srcHash && cache) await cache.store(srcHash, encoding, null);
      }
    }
  };
  let next = 0;
  const workerCount = Math.min(cache ? 16 : 4, sources.length);
  const workers = await Promise.allSettled(Array.from({ length: workerCount }, async () => {
    while (next < sources.length) await compressOne(sources[next++]!);
  }));
  const failure = workers.find(worker => worker.status === 'rejected');
  if (failure) throw failure.reason;
  return written;
}
