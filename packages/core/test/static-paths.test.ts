import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { h } from 'what-framework';
import type { PageRoute } from '../src/manifest.js';
import { renderStaticPages } from '../src/static-render.js';

const page: PageRoute = {
  filePath: 'src/pages/docs/[lang]/[...rest].tsx', urlPattern: '/docs/:lang/*rest',
  mode: 'static', hasLoader: false, hasGetServerData: false, config: {},
};
const component = () => h('main', null, 'docs');
const entry = (rest: unknown, lang: unknown = 'en') => ({ params: { lang, rest } });
let outDir: string;

beforeEach(() => { outDir = mkdtempSync(join(tmpdir(), 'vura-static-paths-')); });
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(outDir, { recursive: true, force: true });
});

describe('getStaticPaths', () => {
  it('does not evaluate server pages or enumerate plain pages, and warns and skips missing exports', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const getStaticPaths = vi.fn();
    const plain = { ...page, filePath: 'about.tsx', urlPattern: '/about' };
    const server = { ...page, filePath: 'server.tsx', mode: 'server' as const };
    const results = await renderStaticPages([page, server, plain], async file => {
      if (file === server.filePath) throw new Error('server page evaluated');
      return file === page.filePath ? { default: component } : { default: component, getStaticPaths };
    }, outDir);
    expect(results.map(r => r.urlPattern)).toEqual(['/about']);
    expect(getStaticPaths).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('getStaticPaths'));
    expect(existsSync(join(outDir, 'static/docs'))).toBe(false);
  });

  it('preserves decoded catch-alls and exposes the encoded URL to legacy data and the result', async () => {
    const getStaticPaths = vi.fn(async () => ({ paths: [entry(['first guide', 'café'], 42), entry('a/b')] }));
    const results = await renderStaticPages([page], async () => ({
      getStaticPaths,
      getServerData: ({ params, url }) => ({ title: params.lang + ':' + params.rest + ':' + url }),
      default: ({ title }) => h('main', null, String(title)),
    }), outDir);
    expect(getStaticPaths).toHaveBeenCalledTimes(1);
    expect(results.map(r => r.urlPattern)).toEqual(['/docs/42/first%20guide/caf%C3%A9', '/docs/en/a/b']);
    expect(results[0].html).toContain('42:first guide/café:/docs/42/first%20guide/caf%C3%A9');
    expect(existsSync(join(outDir, 'static/docs/42/first guide/café/index.html'))).toBe(true);
    expect(results[1].html).toContain('en:a/b:/docs/en/a/b');
  });

  it('hydrates params even without a loader and keeps legacy props separate from route params', async () => {
    const dynamic = { ...page, mode: 'hybrid' as const };
    const getStaticPaths = () => ({ paths: [entry('intro')] });
    for (const legacy of [false, true]) {
      const [result] = await renderStaticPages([dynamic], async () => ({
        getStaticPaths,
        getServerData: legacy ? () => ({ title: 'legacy', params: { rest: 'wrong' } }) : undefined,
        default: ({ params, title }) => h('main', null, String(title ?? 'plain') + ':' + params.rest),
      }), join(outDir, String(legacy)));
      expect(result.html).toContain(`<main>${legacy ? 'legacy' : 'plain'}:intro</main>`);
      const payload = JSON.parse(result.html.match(/id="__VURA_LOADER__"[^>]*>(.*?)<\/script>/)![1]);
      expect(payload.params).toEqual({ lang: 'en', rest: 'intro' });
      expect(payload.legacy).toBe(legacy || undefined);
      expect(payload.page?.title).toBe(legacy ? 'legacy' : undefined);
    }
  });

  it.each([
    'a/b', '..', '.', '', '%2e%2e', '%252f', 'a\\b', '?query', '#hash', 'a\0b', ':other', '*rest',
    'file.', 'x ', 'CON', [['array']], null, false, {}, Infinity,
  ])('rejects unsafe single-segment params: %j', async lang => {
    await expect(renderStaticPages([page], async () => ({
      default: component, getStaticPaths: () => ({ paths: [entry('ok', lang)] }),
    }), outDir)).rejects.toThrow(/getStaticPaths.*lang/);
    expect(existsSync(join(outDir, 'static'))).toBe(false);
  });

  it.each([
    { rest: '../../out' }, { rest: '/root' }, { rest: 'a//b' }, { rest: 'a/' },
    { rest: [] }, { rest: ['a/b'] }, { rest: ['a', '..'] }, { rest: 'a/%2F/b' },
  ])('rejects invalid catch-all values: %j', async ({ rest }) => {
    await expect(renderStaticPages([page], async () => ({
      default: component, getStaticPaths: () => ({ paths: [entry(rest)] }),
    }), outDir)).rejects.toThrow(/getStaticPaths.*rest/);
  });

  it.each([
    null, {}, { paths: 'no' }, { paths: [null] }, { paths: [{ params: { lang: 'en' } }] },
    { paths: [{ params: { lang: 'en', rest: 'a', extra: 'x' } }] },
    { paths: [], fallback: true }, { paths: [], fallback: 'blocking' },
  ])('reports malformed results and unsupported fallback: %j', async result => {
    await expect(renderStaticPages([page], async () => ({
      default: component, getStaticPaths: () => result,
    }), outDir)).rejects.toThrow(/src\/pages\/docs.*getStaticPaths/);
  });

  it('rejects duplicate paths before any loaders or file writes, including literal and server routes', async () => {
    const loader = vi.fn();
    for (const mode of ['static', 'hybrid', 'client', 'server'] as const) {
      const fixed = { ...page, filePath: 'fixed.tsx', urlPattern: '/docs/en/intro', mode };
      await expect(renderStaticPages([page, fixed], async () => ({
        default: component, loader, getStaticPaths: () => ({ paths: [entry('intro')] }),
      }), outDir)).rejects.toThrow(/collision.*\/docs\/en\/intro.*fixed\.tsx/i);
    }
    await expect(renderStaticPages([page], async () => ({
      default: component, loader, getStaticPaths: () => ({ paths: [entry('a/b'), entry(['a', 'b'])] }),
    }), outDir)).rejects.toThrow(/collision.*\/docs\/en\/a\/b/i);
    expect(loader).not.toHaveBeenCalled();
    expect(existsSync(join(outDir, 'static'))).toBe(false);
  });

  it('never follows a symlink out of the output tree', async () => {
    mkdirSync(join(outDir, 'static'));
    mkdirSync(join(outDir, 'outside'));
    symlinkSync(join(outDir, 'outside'), join(outDir, 'static/docs'), 'junction');
    await expect(renderStaticPages([page], async () => ({
      default: component, getStaticPaths: () => ({ paths: [entry('intro')] }),
    }), outDir)).rejects.toThrow(/symlink/i);
    expect(existsSync(join(outDir, 'outside/en'))).toBe(false);
  });

  it.each(['_then/pages', '__tasks/run', '__health', 'api/route', '404.html', 'a/index.html'])(
    'does not write a catch-all over reserved output %s', async rest => {
      await expect(renderStaticPages([{ ...page, urlPattern: '/*rest' }], async () => ({
        default: component, getStaticPaths: () => ({ paths: [{ params: { rest } }] }),
      }), outDir)).rejects.toThrow(/reserved output/);
    },
  );

  it('rejects two enumerators claiming the same file even with different case', async () => {
    const other = { ...page, filePath: 'other.tsx', urlPattern: '/docs/en/:name', mode: 'hybrid' as const };
    await expect(renderStaticPages([page, other], async file => ({
      default: component, getStaticPaths: () => ({ paths: [file === other.filePath ? { params: { name: 'INTRO' } } : entry('intro')] }),
    }), outDir)).rejects.toThrow(/other\.tsx.*collision.*\/docs\/en\/INTRO.*src\/pages\/docs/);
    expect(existsSync(join(outDir, 'static'))).toBe(false);
  });
});
