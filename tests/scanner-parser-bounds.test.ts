import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

for (const [modulePath, body] of [
  ['packages/core/dist/manifest.js', `mod.extractPageConfig('import' + ' '.repeat(100_000) + 'x');`],
  ['packages/compiler/dist/index.js', `mod.scanRoute('import' + ' '.repeat(100_000) + 'x', 'tsx');`],
  ['packages/core/dist/manifest.js', `mod.fileToUrlPattern('['.repeat(100_000) + 'x.ts', '');`],
  ['packages/core/dist/manifest.js', `mod.fileToUrlPattern('/('.repeat(50_000) + 'x.ts', '');`],
  ['packages/adapter-cloudflare/dist/index.js', `mod.generateWorkerEntry([{ filePath: 'x' + '_'.repeat(100_000) + 'y.ts', urlPattern: '/api/test', methods: ['GET'], kind: 'serverless', config: {} }], '/', '/');`],
]) {
  it(`bounds adversarial parser input: ${modulePath} ${body.split('(')[0]}`, () => {
    // One second is the deadline of the parser, not a speed benchmark. A failing
    // implementation is stopped so quadratic regressions cannot wedge the suite.
    // The module loads before the clock starts: the adapter is 240 files, which
    // took a busy machine 0.7 seconds, and its parser needs a millisecond.
    const script = `import { runInThisContext } from 'node:vm';
      globalThis.mod = await import(${JSON.stringify(pathToFileURL(resolve(modulePath)).href)});
      runInThisContext(${JSON.stringify(body)}, { timeout: 1_000 });
      process.stdout.write('ok');`;
    expect(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 14_000 })).toBe('ok');
  });
}
