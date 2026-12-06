// Docs teach the route config that create-vura writes: `compute.class` for
// where a route runs. `kind: 'serverless'` and `kind: 'hot'` are the older
// names (see reference/route-kinds.md). A code sample may still show one,
// but only with a comment that says it is legacy, on the line or the line
// above, so a reader copying samples never picks up the old form by accident.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PAGES = fileURLToPath(new URL('../pages', import.meta.url));
const LEGACY_KIND = /\bkind\s*[:=]\s*['"](serverless|hot)['"]/;

function pages(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return pages(path);
    return /\.(md|html)$/.test(name) ? [path] : [];
  });
}

/** Lines inside ``` fences (Markdown) or <pre> blocks (HTML), with their line numbers. */
function codeLines(text) {
  const lines = text.split('\n');
  const out = [];
  let fence = false;
  let pre = false;
  lines.forEach((line, index) => {
    if (/^\s*```/.test(line)) {
      fence = !fence;
      return;
    }
    if (/<pre[\s>]/.test(line)) pre = true;
    if (fence || pre) out.push({ line, number: index + 1, previous: lines[index - 1] ?? '' });
    if (/<\/pre>/.test(line)) pre = false;
  });
  return out;
}

describe('route config in docs samples', () => {
  const files = pages(PAGES);

  it('finds the docs pages', () => {
    expect(files.length).toBeGreaterThan(30);
  });

  it('marks every legacy route kind in a code sample as legacy', () => {
    const offenders = files.flatMap((file) =>
      codeLines(readFileSync(file, 'utf8'))
        .filter(({ line, previous }) => LEGACY_KIND.test(line) && !/legacy/i.test(line) && !/legacy/i.test(previous))
        .map(({ line, number }) => `${relative(PAGES, file)}:${number}: ${line.trim()}`),
    );
    expect(offenders).toEqual([]);
  });

  it('catches an unmarked legacy kind', () => {
    const sample = "```ts\nexport const kind = 'hot';\n```\n";
    expect(codeLines(sample).some(({ line }) => LEGACY_KIND.test(line))).toBe(true);
  });
});
