import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { build, buildManifest } from '@celsian/vura-core';
import { lambdaAdapter } from '../src/index.js';

describe('adapter-lambda pages asset symlink containment', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a symlink inside assets/ that escapes the asset root', async () => {
    const project = await mkdtemp(join(tmpdir(), 'vura-lambda-symlink-'));
    const outside = await mkdtemp(join(tmpdir(), 'vura-lambda-secret-'));
    dirs.push(project, outside);

    await mkdir(join(project, 'src/pages'), { recursive: true });
    await mkdir(join(project, 'public'), { recursive: true });
    await writeFile(join(project, 'package.json'), JSON.stringify({ name: 'lambda-sec', type: 'module' }));
    await writeFile(join(project, 'public/ok.txt'), 'public-ok\n');
    await writeFile(join(outside, 'secret.txt'), 'TOP-SECRET-OUTSIDE\n');
    await writeFile(join(project, 'src/pages/index.tsx'), 'export default function Home() { return "hi"; }\n');

    const manifest = await buildManifest(project);
    const outDir = join(project, 'dist');
    await mkdir(join(outDir, 'static'), { recursive: true });
    await writeFile(join(outDir, 'static/index.html'), '<!doctype html><h1>ok</h1>');
    await mkdir(join(outDir, 'public'), { recursive: true });
    await writeFile(join(outDir, 'public/ok.txt'), 'public-ok\n');

    await build(manifest, { adapter: lambdaAdapter() }, project, outDir);

    const assetsDir = join(outDir, 'lambda', '__pages', 'assets');
    await symlink(join(outside, 'secret.txt'), join(assetsDir, 'leak.txt'));

    const pagesMod = await import(pathToFileURL(join(outDir, 'lambda', '__pages', 'index.js')).href) as {
      handler: (event: Record<string, unknown>) => Promise<{ statusCode: number; body: string }>;
    };

    const okRes = await pagesMod.handler({
      rawPath: '/ok.txt',
      requestContext: { http: { method: 'GET' } },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.body).toBe('public-ok\n');

    const leakRes = await pagesMod.handler({
      rawPath: '/leak.txt',
      requestContext: { http: { method: 'GET' } },
    });
    expect(leakRes.statusCode).toBe(404);
    expect(leakRes.body).not.toContain('TOP-SECRET-OUTSIDE');
  });
});
