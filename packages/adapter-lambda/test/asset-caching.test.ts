/**
 * The pages function serves dist/public and dist/static from its bundle with
 * the Node server's caching policy: content-hashed client bundles are
 * immutable, everything else, public/ included, revalidates.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { lambdaAdapter } from '../src/index.js';

function event(path: string): string {
  return JSON.stringify({
    version: '2.0', routeKey: `GET ${path}`, rawPath: path, rawQueryString: '',
    headers: { host: 'example.com' }, isBase64Encoded: false,
    requestContext: { domainName: 'example.com', http: { method: 'GET', path } },
  });
}

describe('lambdaAdapter asset caching', () => {
  it('revalidates public/ files and keeps hashed client bundles immutable', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vura-lambda-asset-cache-'));
    try {
      const outDir = join(root, 'dist');
      mkdirSync(join(outDir, 'public'), { recursive: true });
      mkdirSync(join(outDir, 'static', '_then', 'pages'), { recursive: true });
      writeFileSync(join(outDir, 'public', 'robots.txt'), 'User-agent: *\n');
      writeFileSync(join(outDir, 'static', '_then', 'pages', 'home.0123456789ab.js'), 'export {};\n');
      await lambdaAdapter().buildEnd({
        serverEntry: join(outDir, 'server', 'entry.js'),
        clientDir: join(outDir, 'client'),
        manifest: { api: [], pages: [], layouts: [], timestamp: new Date().toISOString() },
        projectRoot: root,
        outDir,
      });
      const entry = pathToFileURL(join(outDir, 'lambda', '__pages', 'index.js')).href;
      const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
const mod = await import(${JSON.stringify(entry)});
const robots = await mod.handler(${event('/robots.txt')});
const bundle = await mod.handler(${event('/_then/pages/home.0123456789ab.js')});
console.log(JSON.stringify({ robots: robots.headers['cache-control'], bundle: bundle.headers['cache-control'] }));
`], { encoding: 'utf8' }));
      expect(out).toEqual({ robots: 'public, max-age=0, must-revalidate', bundle: 'public, max-age=31536000, immutable' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
