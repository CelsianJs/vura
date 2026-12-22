import { describe, it, expect } from 'vitest';
import { preloadImages, wrapDocument, type ImagePreload } from '../src/document.js';
import { extractPageConfig } from '../src/manifest.js';

describe('page.imagePreloads', () => {
  it('validates literal preload data before any server page is emitted', () => {
    for (const bad of [null, {}, 12, [null], [{href: 'https://bad.example/a.png'}]]) {
      const source = 'export const page = {mode: "server", imagePreloads: ' + JSON.stringify(bad) + '}';
      expect(() => extractPageConfig(source)).toThrow(/image preload/i);
    }
  });
  it('keeps an absent or empty list byte-identical and preserves raw head and modulepreloads', () => {
    const options = { title: 'Page', meta: [], head: '<link rel="icon">', preloads: ['/a.js'], scripts: [], styles: [] };
    const regular = wrapDocument('', options);
    expect(regular).toBe(wrapDocument('', { ...options, imagePreloads: [] }));
    expect(regular).not.toContain('rel="preload"');
    const priority = wrapDocument('', { ...options, imagePreloads: [{ href: '/a.jpg' }] });
    expect(priority.replace(preloadImages([{ href: '/a.jpg' }]), '')).toBe(regular);
  });
  it('emits nothing by default and deduplicates identical responsive hints', () => {
    const hero = { srcset: '/media/hero/41a2d95f85061330c660-746.webp 746w, /a.webp?v=1&b=2 960w',
      sizes: 'min(45.834vw, 640px)', media: '(min-width: 768px)' };
    expect(preloadImages([])).toBe('');
    expect(preloadImages([hero, { ...hero }])).toBe(
      '<link rel="preload" as="image" fetchpriority="high" imagesrcset="/media/hero/41a2d95f85061330c660-746.webp 746w, /a.webp?v=1&amp;b=2 960w" imagesizes="min(45.834vw, 640px)" media="(min-width: 768px)">');
    expect(preloadImages([hero, { ...hero, media: '(max-width: 767px)' }]).match(/<link/g)).toHaveLength(2);
  });
  it('escapes all attributes and ignores unrecognized fields', () => {
    const injected = '"<x>&';
    const field = { href: '/a.jpg?q=' + injected, media: injected, onload: 'alert(1)' };
    expect(preloadImages([field])).toBe(
      '<link rel="preload" as="image" fetchpriority="high" href="/a.jpg?q=&quot;&lt;x&gt;&amp;" media="&quot;&lt;x&gt;&amp;">');
    expect(preloadImages([{srcset: '/a.jpg 400w', sizes: injected}])).toContain('imagesizes="&quot;&lt;x&gt;&amp;"');
  });
  it.each([{}, {href: '//bad'}, {href: 'https://bad'}, {href: '/\\bad'}, {href: 'data:abc'},
    {srcset: '/a.webp 1w'}, {sizes: '1vw'}, {href:'/a',sizes:'100vw'}, {href:'/a',media: 3},
    ...['/a 0w', '/a 2x', '/a 2w, //bad 1w', '/a 1w, /b 1w', '/a 3w,', '/a 4w, javascript:foo 2w']
      .map(srcset => ({srcset, sizes: '100vw'}))])('rejects invalid hints: %o', input => {
    expect(() => preloadImages([input as ImagePreload])).toThrow(/image preload/i);
  });
});
