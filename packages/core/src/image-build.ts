import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import type { ImageManifest } from './image.js';
import { DEFAULT_WIDTHS, imageWidths } from './image-widths.js';

export interface ImageConfig {
  /** Explicit public URL paths. No globs, filesystem paths or remote origins. */
  local: readonly string[];
  widths?: readonly number[];
  quality?: number;
}

type Format = 'png' | 'jpeg' | 'webp';
// Sharp belongs to the application, not to the framework or its browser entry.
interface Pipeline {
  metadata(): Promise<{ format: string; width: number; height: number; orientation?: number; pages?: number }>;
  rotate(): Pipeline;
  resize(options: { width: number; withoutEnlargement: boolean }): Pipeline;
  webp(options: { quality: number }): Pipeline;
  png(options: { quality: number }): Pipeline;
  jpeg(options: { quality: number; mozjpeg: boolean }): Pipeline;
  toBuffer(): Promise<Buffer>;
}
type Sharp = (data: Buffer, options: { limitInputPixels: number }) => Pipeline;

const MAX_WIDTH = 4096;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_PIXELS = 40_000_000;

async function publicFile(root: string, src: string) {
  if (typeof src !== 'string' || !/^\/(?:[\w~-][\w.~-]*\/)*[\w~-][\w.~-]*\.(?:jpe?g|png|webp)$/i.test(src)) {
    throw new Error(`[vura] images.local expects a public JPEG, PNG or WebP path; got ${JSON.stringify(src)}.`);
  }
  const base = existsSync(join(root, 'public')) ? 'public' : 'src/public';
  const file = join(root, base, src);
  let current = root;
  for (const part of (base + src).split('/')) {
    current = join(current, part);
    const entry = await lstat(current);
    if (entry.isSymbolicLink()) throw new Error(`[vura] images.local cannot follow symlinks: ${src}.`);
    if (current === file && (!entry.isFile() || entry.size > MAX_BYTES)) throw new Error(`[vura] Expected a file up to 16 MiB: ${src}.`);
  }
  return file;
}

// Reject mislabeled content before a decoder sees it. Sharp reports animated
// PNGs as single-page images, so check the pre-IDAT animation control chunk.
function sourceFormat(data: Buffer): Format | undefined {
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpeg';
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (data.toString('hex', 0, 8) !== '89504e470d0a1a0a') return;
  for (let offset = 8; offset + 12 <= data.length; offset += data.readUInt32BE(offset) + 12) {
    const name = data.toString('latin1', offset + 4, offset + 8);
    if (name === 'acTL') return;
    if (name === 'IDAT') return 'png';
  }
}

/** Generate only candidates that beat the original or the next larger file. */
async function encode(sharp: Sharp, data: Buffer, src: string, widths: readonly number[], quality: number,
  outputs: Map<string, Buffer>): Promise<ImageManifest[string]> {
  const format = sourceFormat(data);
  if (!format || !src.toLowerCase().replace(/\.jpg$/, '.jpeg').endsWith('.' + format)) {
    throw new Error('animated or mislabeled image');
  }
  const input = () => sharp(data, { limitInputPixels: MAX_PIXELS });
  const meta = await input().metadata();
  if (meta.format !== format || (meta.pages ?? 1) > 1) throw new Error('animated or mislabeled image');
  const [width, height] = (meta.orientation ?? 1) >= 5 ? [meta.height, meta.width] : [meta.width, meta.height];
  const candidates = async (target: Format) => {
    let limit = data.length;
    const set: string[] = [];
    for (const w of imageWidths(width, widths).reverse()) {
      // Keep the original as the full-resolution fallback; never re-encode
      // at the same size in the same format, or label smaller pixels as larger.
      if (w <= MAX_WIDTH && (w !== width || target !== format)) {
        const pipeline = input().rotate().resize({ width: w, withoutEnlargement: true });
        const bytes = await (target === 'jpeg' ? pipeline.jpeg({ quality, mozjpeg: true }) : pipeline[target]({ quality })).toBuffer();
        if (bytes.length < limit) {
          const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 20);
          const path = `/_then/images/${hash}.${target}`;
          outputs.set(path, bytes);
          set.unshift(`${path} ${w}w`);
          limit = bytes.length;
          continue;
        }
      }
      if (w === width) set.unshift(`${src} ${width}w`);
    }
    return limit === data.length ? undefined : set.join(', ');
  };
  return { width, height, srcset: await candidates(format), webp: format === 'webp' ? undefined : await candidates('webp') };
}

/** No request-time transformer. An unavailable encoder simply leaves the original URL in use. */
export async function prepareImages(projectRoot: string, outDir: string, config?: ImageConfig): Promise<ImageManifest> {
  if (config === undefined) return {};
  const { local, widths = DEFAULT_WIDTHS, quality = 75 } = config;
  if (!Array.isArray(local) || local.length > 128) throw new Error('[vura] images.local must list at most 128 public files.');
  if (!Array.isArray(widths) || !widths.length || widths.length > 16 ||
      widths.some(w => !Number.isInteger(w) || w < 1 || w > MAX_WIDTH)) {
    throw new Error('[vura] images.widths must list 1–16 integers from 1 to 4096.');
  }
  if (!Number.isInteger(quality) || quality < 1 || quality > 100) throw new Error('[vura] images.quality must be an integer from 1 to 100.');
  const files = new Map<string, string>();
  for (const src of new Set(local)) files.set(src, await publicFile(projectRoot, src));
  if (!files.size) return {};
  let sharp: Sharp;
  try {
    sharp = createRequire(resolve(projectRoot, 'package.json'))('sharp');
  } catch {
    console.warn('[vura] Cannot load sharp from this project. Serving original images; install sharp to build variants.');
    return {};
  }
  const manifest: ImageManifest = {};
  for (const [src, file] of files) {
    const data = await readFile(file);
    const outputs = new Map<string, Buffer>();
    try {
      manifest[src] = await encode(sharp, data, src, widths, quality, outputs);
    } catch (error) {
      console.warn(`[vura] Serving original ${src}: ${(error as Error).message}`);
      continue;
    }
    if (outputs.size) await mkdir(join(outDir, 'static', '_then', 'images'), { recursive: true });
    for (const [path, bytes] of outputs) await writeFile(join(outDir, 'static', path), bytes);
  }
  return manifest;
}
