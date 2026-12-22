/**
 * Pure HTML document shell and escaping helpers (no Node built-ins so
 * serverless adapters can bundle runtime/pages.ts with platform: 'neutral').
 */

/** The title of a page that sets none. */
export const DEFAULT_PAGE_TITLE = 'Vura App';

/** A client page's body until its browser module mounts the app. */
export const CLIENT_PAGE_SHELL = '<div id="loading">Loading...</div>';

export interface DocumentOptions {
  title: string;
  meta: Array<Record<string, string>>;
  styles: string[];
  scripts: string[];
  /**
   * Modules the scripts import, written as `<link rel="modulepreload">` so
   * the browser fetches them in parallel with the scripts instead of after
   * parsing each one.
   */
  preloads?: string[];
  imagePreloads?: readonly ImagePreload[];
  head: string;
  /**
   * Markup appended after the app root and before the script tags.
   *
   * This is where the serialized loader payload goes. It must be OUTSIDE
   * `<div id="app">`: hydration walks the server-rendered DOM node for node,
   * and an extra child the client tree does not produce is a mismatch.
   */
  bodyEnd?: string;
  /**
   * The document language, written to `<html lang>`. A page sets it with
   * `export const page = { lang: 'fr' }`. Defaults to `en`.
   */
  lang?: string;
  /**
   * Text direction, written to `<html dir>`. Only `ltr`, `rtl` and `auto`, in any
   * case, are written; anything else is left off, and the browser's default is `ltr`.
   */
  dir?: string;
}

/** Whitelist the same page fields in prerendered, buffered and streamed HTML. */
export function pageDocument(config: Partial<DocumentOptions>, scripts: string[], bodyEnd: string, preloads?: string[]): DocumentOptions {
  const { title, meta, styles, head, lang, dir } = config;
  return { title: title ?? DEFAULT_PAGE_TITLE, meta: meta ?? [], styles: styles ?? [], head: head ?? '',
    lang, dir, scripts, bodyEnd, preloads, imagePreloads: config.imagePreloads };
}

export type ImagePreload = { media?: string } & (
  | { href: string; srcset?: never; sizes?: never }
  | { href?: never; srcset: string; sizes: string }
);

const path = /^\/(?!\/)[^\s\\,\x00-\x1f\x7f]+$/;
const text = (s: unknown): s is string => typeof s === 'string' && !!s.trim();

/** Public, origin-relative assets only. No fallback href for responsive images. */
export function preloadImages(images: readonly ImagePreload[]): string {
  if (!Array.isArray(images)) throw new Error('Expected an array of image preloads');
  const tags = new Set<string>();
  for (const entry of images) {
    if (!entry || typeof entry !== 'object') throw new Error('Invalid image preload');
    const { href, srcset, sizes, media } = entry;
    let attrs: string;
    if (text(srcset) && text(sizes) && href === undefined) {
      const widths = new Set<string>();
      for (const candidate of srcset.split(',')) {
        const [url, width, extra] = candidate.trim().split(/\s+/);
        if (!url || !path.test(url) || !width || !/^[1-9]\d*w$/.test(width) || widths.has(width) || extra)
          throw new Error('Image preload needs local paths with distinct width descriptors');
        widths.add(width);
      }
      attrs = 'imagesrcset="' + escapeHtml(srcset) + '" imagesizes="' + escapeHtml(sizes) + '"';
    } else if (text(href) && path.test(href) && srcset === undefined && sizes === undefined) {
      attrs = 'href="' + escapeHtml(href) + '"';
    } else throw new Error('Image preload expects href or srcset and sizes');
    if (media !== undefined && !text(media)) throw new Error('Invalid image preload media condition');
    if (media) attrs += ' media="' + escapeHtml(media) + '"';
    tags.add('<link rel="preload" as="image" fetchpriority="high" ' + attrs + '>');
  }
  return [...tags].join('\n');
}

const DIRECTIONS = new Set(['ltr', 'rtl', 'auto']);

/** The attributes on `<html>`: lang always, dir only when it is a real direction. */
function htmlAttributes(lang: unknown, dir: unknown): string {
  const value = typeof lang === 'string' ? lang : 'en';
  const d = typeof dir === 'string' ? dir.toLowerCase() : '';
  const direction = DIRECTIONS.has(d) ? ` dir="${d}"` : '';
  return `lang="${escapeHtml(value)}"${direction}`;
}

const VALID_ATTR_NAME = /^[A-Za-z_:][\w:.-]*$/;

function escapeInlineStyle(css: string): string {
  return css.replace(/<\/(style)/gi, '<\\/$1');
}

/** The document either side of the app root (shared by buffered and streaming SSR). */
export function documentShell(opts: DocumentOptions): { open: string; close: string } {
  const metaTags = opts.meta
    .map(m => `<meta ${Object.entries(m).map(([k, v]) => {
      if (!VALID_ATTR_NAME.test(k)) throw new Error(`Invalid meta attribute name: ${k}`);
      return `${k}="${escapeHtml(v)}"`;
    }).join(' ')}>`)
    .join('\n    ');

  const styleTags = opts.styles
    .map(s => s.startsWith('http')
      ? `<link rel="stylesheet" href="${escapeHtml(s)}">`
      : `<style>${escapeInlineStyle(s)}</style>`)
    .join('\n    ');

  const scriptTags = opts.scripts
    .map(s => `<script type="module" src="${escapeHtml(s)}"></script>`)
    .join('\n    ');

  // Each tag ends its own line, so a page without preloads keeps its markup.
  const preloadTags = (opts.preloads ?? [])
    .map(href => `<link rel="modulepreload" href="${escapeHtml(href)}">\n    `)
    .join('');

  const open = `<!DOCTYPE html>
<html ${htmlAttributes(opts.lang, opts.dir)}>
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(opts.title)}</title>
    ${metaTags}
    ${preloadImages(opts.imagePreloads ?? [])}${styleTags}
    ${preloadTags}${opts.head}
</head>
<body>
    <div id="app">`;

  const close = `</div>
    ${opts.bodyEnd ?? ''}
    ${scriptTags}
</body>
</html>`;

  return { open, close };
}

export function wrapDocument(bodyHtml: string, opts: DocumentOptions): string {
  const { open, close } = documentShell(opts);
  return `${open}${bodyHtml}${close}`;
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Render an escaped HTML error overlay for development servers (never use in production). */
export function formatDevErrorHtml(error: Error, heading = '500 Server Error'): string {
  const name = error.name || 'Error';
  const message = error.message || 'Unknown error';
  const stack = error.stack ?? `${name}: ${message}`;
  const loc = /^\s+at\s+(?:.+?\s+\()?(.+?:\d+:\d+)\)?$/m.exec(stack)?.[1];
  const locHtml = loc ? `<p class="vura-err-loc">${escapeHtml(loc)}</p>` : '';
  return `<style>body{margin:0;background:#111318;color:#f3f4f6;font:14px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}.vura-err{max-width:960px;margin:2rem auto;padding:1.5rem;border:1px solid #ef4444;border-radius:8px;background:#181b22}.vura-err h1{margin:0 0 .5rem;font-size:1rem;color:#f87171}.vura-err-msg{margin:0 0 .75rem;font-size:1.1rem;color:#fff}.vura-err-loc{margin:0 0 1rem;color:#fbbf24}.vura-err-stack{margin:0;padding:1rem;overflow:auto;border-radius:6px;background:#0d0f14;color:#d1d5db;white-space:pre-wrap;word-break:break-word}</style><main class="vura-err"><h1>${escapeHtml(heading)}</h1><p class="vura-err-msg">${escapeHtml(`${name}: ${message}`)}</p>${locHtml}<pre class="vura-err-stack">${escapeHtml(stack)}</pre></main>`;
}
