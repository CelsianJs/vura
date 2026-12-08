import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { importBundle } from '../src/commands/shared.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'vura-import-bundle-'));
  roots.push(root);
  mkdirSync(join(root, 'node_modules', 'fake-dep'), { recursive: true });
  writeFileSync(join(root, 'node_modules', 'fake-dep', 'package.json'), JSON.stringify({ name: 'fake-dep', type: 'module', exports: './index.js' }));
  writeFileSync(join(root, 'node_modules', 'fake-dep', 'index.js'), 'export const value = 42;\n');
  return root;
}

describe('importBundle (vura dev and vura tasks)', () => {
  it('gives each import a fresh module and leaves no file behind', async () => {
    const root = project();
    const text = 'export const box = { hits: 0 };\n';
    const first = await importBundle(root, 'src/api/hello.ts', text);
    const second = await importBundle(root, 'src/api/hello.ts', text);
    const third = await importBundle(root, 'src/pages/index.tsx', text);

    (first.box as { hits: number }).hits++;
    expect((second.box as { hits: number }).hits).toBe(0);
    expect(third.box).not.toBe(first.box);
    // `vura dev` reimports on every save; a file per reimport used to pile up.
    expect(readdirSync(join(root, 'node_modules', '.then-dev-cache'))).toEqual([]);
  });

  it('resolves a later dynamic import from the project after its file is gone', async () => {
    const root = project();
    const mod = await importBundle(root, 'src/api/lazy.ts', "export async function later() { return (await import('fake-dep')).value; }\n");
    expect(readdirSync(join(root, 'node_modules', '.then-dev-cache'))).toEqual([]);
    expect(await (mod.later as () => Promise<number>)()).toBe(42);
  });
});
