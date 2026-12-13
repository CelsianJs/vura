import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderToString } from 'what-framework/server';
import { Image } from '../src/image.js';
import { prepareImages } from '../src/image-build.js';

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'vura-image-'));
  roots.push(root);
  await mkdir(join(root, 'public'));
  return root;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('Image', () => {
  it('passes through unprepared local and remote URLs without fetching them', () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    for (const src of ['/logo.svg', '/a.png', 'https://example.org/p.jpg']) {
      const html = renderToString(Image({ src, alt: '', width: 240, height: 120, class: 'cover' }));
      expect(html).toContain(`src="${src}"`);
      expect(html).toContain('alt=""');
      expect(html).toContain('class="cover"');
      expect(html).toContain('loading="lazy"');
      expect(html).toContain('decoding="async"');
      expect(html).not.toMatch(/srcset|sizes|picture/);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('caps, sorts and deduplicates custom loader candidates, preserving the original fallback', () => {
    const src = 'https://media.example/photo.jpg';
    const loader = vi.fn(({ width, quality }) => `https://cdn.example/${width}/q${quality}.jpg`);
    const props = { src, alt: 'Sample', width: 320, widths: [640, 160, 160], loader, sizes: '50vw', loading: 'eager' as const };
    const html = renderToString(Image(props));
    expect(loader.mock.calls.map(([arg]) => arg)).toEqual([
      { src, width: 160, quality: 75 }, { src, width: 320, quality: 75 },
    ]);
    expect(html).toContain('srcset="https://cdn.example/160/q75.jpg 160w, https://cdn.example/320/q75.jpg 320w"');
    expect(html).toContain('sizes="50vw"');
    expect(html).toContain('loading="eager"');
    expect(html).toContain(`src="${src}"`);
    expect(renderToString(Image({ ...props, unoptimized: true }))).not.toContain('srcset');
    expect(loader).toHaveBeenCalledTimes(2);
    expect(() => Image({ ...props, loader: () => 'javascript:alert(1)' })).toThrow(/URL/);
    expect(() => Image({ ...props, width: 0 })).toThrow(/width/);
  });
});

describe('prepareImages', () => {
  it('does nothing by default and rejects unsafe paths before opening an encoder', async () => {
    const root = await fixture();
    const out = join(root, 'dist');
    await expect(prepareImages(root, out)).resolves.toEqual({});
    for (const src of ['../a.png', '/../../a.png', '/%2e%2e/a.png', '/a\\b.png', '//host/a.png',
      'https://host/a.png', '/a.svg', '/a.png?x', '/a.png#x', '/.hidden/a.png', '/a,2.png']) {
      await expect(prepareImages(root, out, { local: [src] })).rejects.toThrow(/images.local/);
    }
    await expect(prepareImages(root, out, { local: [], quality: 110 })).rejects.toThrow(/quality/);
    await expect(prepareImages(root, out, { local: [], widths: [1.5, 9999] })).rejects.toThrow(/widths/);
    await expect(prepareImages(root, out, { local: [], widths: Array(17).fill(16) })).rejects.toThrow(/widths/);
  });

  it('refuses symlinks anywhere beneath the project root, including the public directory', async () => {
    const root = await fixture();
    await mkdir(join(root, 'outside'));
    await writeFile(join(root, 'outside', 'private.png'), 'secret');
    await symlink(join(root, 'outside'), join(root, 'public', 'photos'), 'junction');
    await expect(prepareImages(root, join(root, 'dist'), { local: ['/photos/private.png'] })).rejects.toThrow(/symlink/);
    const project = join(root, 'nested');
    await mkdir(project);
    await symlink(join(root, 'outside'), join(project, 'public'), 'junction');
    await expect(prepareImages(project, join(project, 'dist'), { local: ['/private.png'] })).rejects.toThrow(/symlink/);
  });

  it('does not advertise any variants when the project cannot load Sharp', async () => {
    const root = await fixture();
    await writeFile(join(root, 'public', 'logo.png'), 'not decoded');
    // Make this independent of any sharp on NODE_PATH in a pnpm test run.
    await mkdir(join(root, 'node_modules', 'sharp'), { recursive: true });
    await writeFile(join(root, 'node_modules', 'sharp', 'index.js'), 'throw new Error("no native binding");');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(prepareImages(root, join(root, 'dist'), { local: ['/logo.png'] })).resolves.toEqual({});
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('sharp'));
  });
});
