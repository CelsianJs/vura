import { expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBuildCache } from '../src/build-cache.js';

it('requires a complete, intact platform stage and leaves no partial Worker copies on a miss', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vura-worker-cache-'));
  try {
    const cache = await createBuildCache(root, { esbuildVersion: 'test', jsxImportSource: 'test', config: {} });
    const stage = 'platform-functions';
    const source = join(root, 'dist');
    const target = join(root, 'restore');
    const entries = ['vura_pages/index.js', 'api/middleware.js'];
    const cached = join(root, '.vura/cache/build', stage);
    for (const rel of entries) {
      mkdirSync(join(source, rel, '..'), { recursive: true });
      writeFileSync(join(source, rel), rel);
    }
    await cache.saveStage(stage, 'key', [], source, source, entries);
    const restore = () => cache.tryRestoreStage(stage, 'key', target, target);
    expect((await restore())?.outputs).toEqual(entries);
    for (const rel of entries) expect(readFileSync(join(target, rel), 'utf8')).toBe(rel);
    rmSync(target, { recursive: true });
    const manifest = JSON.parse(readFileSync(cached + '.json', 'utf8'));
    const legacy = { ...manifest };
    delete legacy.workerDigests;
    writeFileSync(cached + '.json', JSON.stringify(legacy));
    expect(await restore()).toBeNull();
    writeFileSync(cached + '.json', JSON.stringify(manifest));
    const bad = join(cached, entries[1]!);
    rmSync(bad);
    symlinkSync(join(source, entries[1]!), bad);
    expect(await restore()).toBeNull();
    rmSync(bad);
    writeFileSync(bad, 'bad middleware');
    expect(await restore()).toBeNull();
    for (const rel of entries) expect(existsSync(join(target, rel))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
