<!-- description: Serve responsive public images in Vura with build-time Sharp variants, native browser selection and an optional custom URL loader. -->
# Responsive images

`Image` renders a regular `<img>` unless a build has prepared variants or you
provide a URL loader. For a local image, put the original in `public/`, make
`sharp` available in the project at build time, and list its **public URL**:

```ts
// vura.config.ts
import { defineConfig } from '@celsian/vura-core';

export default defineConfig({
  images: {
    local: ['/coast/wave.png'],
    widths: [256, 640, 960],
    quality: 75,
  },
});
```

```tsx
// src/pages/index.tsx
import Image from '@celsian/vura-core/image';

export default function Guide() {
  return (
    <Image
      src="/coast/wave.png"
      alt="A breaking wave beside the jetty"
      width={960}
      height={480}
      sizes="(max-width: 640px) 100vw, 640px"
      style="width: 100%; max-width: 640px; height: auto"
    />
  );
}
```

`sizes` describes the displayed width to the browser. CSS sets the actual
layout. Here the image fills a narrow viewport and stops growing at 640px.
The browser picks a `srcset` candidate based on that size and screen density.
Include the intrinsic dimensions to reserve space even in development.
Prepared images can infer missing dimensions.

## What the build produces

`vura build` preserves the original in `dist/public/` and writes content-hashed
files to `dist/static/_then/images/`. It prepares smaller versions in the
source format and, for JPEG and PNG, offers WebP using `<picture>`. It never
enlarges the source. A candidate that costs as many bytes as the original
or a larger retained version in the same set is omitted. The full-size
original remains available at its original URL.

The component uses the resulting URLs in prerendered HTML, browser bundles,
Node server pages and Vura's managed pages Worker. There is no request-time
optimizer. In development, in standalone use, and on server pages bundled
separately by the Lambda and Cloudflare adapters, unprepared images use
the original. If Sharp cannot load or an image cannot be decoded, the build
warns and uses the original instead of linking to missing files.

| Setting | Meaning |
|---|---|
| `images.local` | Up to 128 explicit, root-relative JPEG, PNG or WebP paths. No directory scan. Uses `src/public/` only when `public/` is absent. |
| `images.widths` | 1–16 integer widths from 1 to 4096. Defaults to 256, 384, 640, 750, 828, 1080, 1200 and 1920. The source width is considered too. |
| `images.quality` | Encoder quality from 1 to 100, default 75. |

Use simple paths made of letters, numbers, underscores, hyphens, tildes and
dots. Missing files, dot-prefixed segments, symlinks, query strings, fragments,
remote URLs and files over 16 MiB are rejected. The decoder is limited to
40 million pixels. Animated or mislabeled images keep their original file.
Leave SVGs and GIFs out of the list; you can still display them with `Image`.

## Component options and remote images

Supply `src` and `alt` (an empty string for decorative images). `loading`
defaults to `lazy`, `decoding` to `async`, and responsive `sizes` to `100vw`.
Use `loading="eager"` for an immediately visible image. `unoptimized` bypasses
both prepared variants and custom loaders. Other image attributes, including
`class` and `style`, go on the `<img>`.

Remote URLs pass directly to the browser. Vura never downloads or proxies
them. If you already have an image service, pass a synchronous `loader`
that returns a root-relative or HTTP(S) URL for each width:

```tsx
<Image
  src="https://media.example.com/coast.jpg"
  alt="The headland at low tide"
  width={960}
  height={480}
  widths={[320, 640]}
  sizes="50vw"
  loader={({ src, width, quality }) => `${src}?w=${width}&q=${quality}`}
/>
```

For a loader, `width` is required and caps the candidates; here the browser
gets 320, 640 and 960. The component's `widths` and `quality` props apply
only to that loader. Keep credentials out of it: it also runs in the browser.
