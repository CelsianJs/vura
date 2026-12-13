import { jsx, type JSX } from 'what-framework/jsx-runtime';
import { DEFAULT_WIDTHS, imageWidths } from './image-widths.js';

/** Only public URLs and dimensions cross from the build to a page. */
export type ImageManifest = Record<string, {
  width: number;
  height: number;
  srcset?: string;
  webp?: string;
}>;

// Replaced by esbuild for built pages. Dev and standalone consumers have
// no prepared assets; they must never point at a URL that doesn't exist.
declare const __VURA_IMAGES__: ImageManifest;

export type ImageLoader = (options: { src: string; width: number; quality: number }) => string;
export type ImageProps = JSX.IntrinsicElements['img'] & {
  src: string;
  alt: string;
  width?: number;
  height?: number;
  sizes?: string;
  /** App-owned URL builder. No loader means no remote transformation. */
  loader?: ImageLoader;
  /** Candidate widths and quality for a custom loader only. */
  widths?: readonly number[];
  quality?: number;
  unoptimized?: boolean;
  srcset?: never;
  srcSet?: never;
};

function loaderSet(loader: ImageLoader, src: string, width: number | undefined,
  widths: readonly number[] = DEFAULT_WIDTHS, quality = 75): string {
  if (!width || !Number.isSafeInteger(width) || width < 1 ||
      !Number.isInteger(quality) || quality < 1 || quality > 100 ||
      widths.some(w => !Number.isSafeInteger(w) || w < 1)) {
    throw new Error('[vura] Image loader needs positive integer width and widths, and quality from 1 to 100.');
  }
  return imageWidths(width, widths).map(w => {
    const url = loader({ src, width: w, quality });
    if (typeof url !== 'string' || !/^(?:\/(?!\/)|https?:\/\/)/i.test(url) || /[\s\\]|,$/.test(url)) {
      throw new Error('[vura] Image loader must return a root-relative or HTTP(S) URL without whitespace.');
    }
    return `${url} ${w}w`;
  }).join(', ');
}

/** A What component. Browsers choose a candidate without a script or a fetch proxy. */
export function Image({ src, alt, width, height, sizes = '100vw', loader, widths, quality,
  unoptimized, loading = 'lazy', decoding = 'async', ...attrs }: ImageProps) {
  const asset = !loader && !unoptimized && typeof __VURA_IMAGES__ !== 'undefined' &&
    Object.hasOwn(__VURA_IMAGES__, src) ? __VURA_IMAGES__[src] : undefined;
  if (asset) {
    width ??= height ? Math.round(height * asset.width / asset.height) : asset.width;
    height ??= Math.round(width * asset.height / asset.width);
  }
  const srcset = loader && !unoptimized ? loaderSet(loader, src, width, widths, quality) : asset?.srcset;
  const img = jsx('img', { ...attrs, alt, width, height, loading, decoding, sizes: srcset ? sizes : undefined, srcset, src });
  return asset?.webp ? jsx('picture', { children: [
    jsx('source', { type: 'image/webp', sizes, srcset: asset.webp }), img,
  ] }) : img;
}

export default Image;
