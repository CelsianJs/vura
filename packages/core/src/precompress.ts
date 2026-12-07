/**
 * Build-time compression of static assets for the Node production server.
 *
 * `vura build` writes a brotli (`.br`) and a gzip (`.gz`) copy next to every
 * compressible file in `dist/static` and `dist/public`, and the server sends
 * the smallest copy the request's `Accept-Encoding` allows. Compressing once at
 * build time costs nothing per request.
 *
 * Brotli runs at quality 9. Quality 11 makes files about 8% smaller and takes
 * about 16 times as long: on a 300-page app, 6 s of CPU against 0.4 s.
 */

import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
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
 * Write `.br` and `.gz` siblings for every compressible file of at least
 * {@link PRECOMPRESS_MIN_BYTES} under `dirs`, and remove siblings left by an
 * earlier build for a file that no longer qualifies, so a stale compressed
 * copy is never served in place of a changed file. A copy that would not be
 * smaller than the file is not written.
 *
 * @returns how many compressed files were written.
 */
export async function precompressStaticAssets(dirs: string[]): Promise<number> {
  const sources = (await Promise.all(dirs.map(listFiles))).flat()
    .filter(file => COMPRESSIBLE_EXTENSIONS.has(extname(file).toLowerCase()));
  let written = 0;
  const compressOne = async (file: string) => {
    const size = (await stat(file)).size;
    const contents = size >= PRECOMPRESS_MIN_BYTES ? await readFile(file) : null;
    for (const { encoding, suffix } of PRECOMPRESSED_ENCODINGS) {
      const target = file + suffix;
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
