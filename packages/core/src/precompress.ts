/**
 * Build-time compression for the Node server. Brotli quality 9 avoids the
 * cost of quality 11 (0.4 s vs 6 s of CPU in a 300-page build).
 */

import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/** Extensions worth compressing. Images, fonts and media are compressed already. */
export const COMPRESSIBLE_EXTENSIONS = new Set(['.html', '.css', '.js', '.mjs', '.json', '.txt', '.xml', '.svg', '.map', '.webmanifest']);

/** Files smaller than this are sent as they are: the saving is below one packet. */
export const PRECOMPRESS_MIN_BYTES = 1024;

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

/**
 * Return the number of smaller copies written. Remove stale copies for files
 * that no longer qualify. Use a separate variants directory for authored
 * assets so generated copies cannot overwrite downloadable archives.
 */
export async function precompressStaticAssets(dirs: (string | { dir: string; variantsDir: string })[]): Promise<number> {
  const sources = (await Promise.all(dirs.map(async entry => {
    const dir = typeof entry === 'string' ? entry : entry.dir;
    const files = await listFiles(dir);
    return files.filter(file => COMPRESSIBLE_EXTENSIONS.has(extname(file).toLowerCase()))
      .map(file => ({ file, dir, variantsDir: typeof entry === 'string' ? undefined : entry.variantsDir }));
  }))).flat();
  let written = 0;
  const compressOne = async ({ file, dir, variantsDir }: (typeof sources)[number]) => {
    const size = (await stat(file)).size;
    const contents = size >= PRECOMPRESS_MIN_BYTES ? await readFile(file) : null;
    for (const { encoding, suffix } of PRECOMPRESSED_ENCODINGS) {
      const target = variantsDir ? join(variantsDir, encoding, relative(dir, file)) : file + suffix;
      const compressed = contents === null
        ? null
        : encoding === 'br'
          ? await brotliAsync(contents, {
              params: {
                [zlibConstants.BROTLI_PARAM_QUALITY]: 9,
                [zlibConstants.BROTLI_PARAM_SIZE_HINT]: contents.length,
              },
            })
          : await gzipAsync(contents, { level: zlibConstants.Z_BEST_COMPRESSION });
      if (compressed && compressed.length < size) {
        if (variantsDir) await mkdir(dirname(target), { recursive: true });
        await writeFile(target, compressed);
        written++;
      } else {
        await rm(target, { force: true });
      }
    }
  };
  // zlib runs on libuv's thread pool; a few files in flight keep it busy
  // without reading every asset of a large app into memory at once.
  let next = 0;
  const workers = await Promise.allSettled(Array.from({ length: Math.min(8, sources.length) }, async () => {
    while (next < sources.length) await compressOne(sources[next++]!);
  }));
  const failure = workers.find(worker => worker.status === 'rejected');
  if (failure) throw failure.reason;
  return written;
}
