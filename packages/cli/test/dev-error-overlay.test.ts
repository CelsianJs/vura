import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { buildManifest } from '@celsian/vura-core';
import { startStandaloneServer } from '../src/commands/dev.js';

const root = mkdtempSync(join(tmpdir(), 'vura-dev-overlay-'));
mkdirSync(join(root, 'src/pages'), { recursive: true });
mkdirSync(join(root, 'node_modules'), { recursive: true });
symlinkSync(
  fileURLToPath(new URL('../node_modules/what-framework', import.meta.url)),
  join(root, 'node_modules/what-framework'),
  'junction',
);
writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'overlay-test', type: 'module' }));
writeFileSync(
  join(root, 'src/pages/broken.tsx'),
  `export const page = { mode: 'server' };
export default function BrokenPage() { return 'never'; }
throw new Error('SyntaxBoom <script>alert(1)</script>');
`,
);

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('vura dev error overlay', () => {
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it('renders an escaped stack and location overlay when a page module fails in dev', async () => {
    const manifest = await buildManifest(root);
    const handle = await startStandaloneServer(manifest, { port: 0, host: '127.0.0.1', projectRoot: root });
    close = handle.close;

    const res = await fetch(`http://127.0.0.1:${handle.port}/broken`, {
      headers: { Accept: 'text/html' },
    });
    expect(res.status).toBe(500);
    const html = await res.text();
    expect(html).toContain('vura-err-stack');
    expect(html).toContain('SyntaxBoom &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)');
    expect(html).toContain('vura-err-loc');
  });
});
