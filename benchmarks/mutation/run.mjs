// usage: node run.mjs <treeDir> <sitesJson> <outJsonl> [id,id,...]
// Grader method (mut.mjs): write one mutant, run the package test files that
// import the module (or site.tests), record killed/survived, restore, verify
// git diff is empty. site.build: rebuild with tsc -b before and after.
import { readFileSync, writeFileSync, readdirSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
const [treeDir, sitesFile, outFile, ids] = process.argv.slice(2);
let sites = JSON.parse(readFileSync(sitesFile, 'utf8'));
if (ids) { const want = new Set(ids.split(',')); sites = sites.filter((s) => want.has(s.id)); }
const env = { ...process.env, VURA_API_URL: 'http://127.0.0.1:9' };
function testsFor(file) {
  const pkg = file.split('/').slice(0, 2).join('/');
  const mod = file.split('/src/')[1].replace(/\.ts$/, '.js');
  const dir = join(treeDir, pkg, 'test');
  return readdirSync(dir).filter((f) => f.endsWith('.test.ts')).filter((f) => {
    const s = readFileSync(join(dir, f), 'utf8');
    return s.includes(`src/${mod}'`) || s.includes(`src/${mod}"`);
  }).map((f) => join(pkg, 'test', f));
}
function build() {
  const b = spawnSync('nice', ['-n', '19', 'pnpm', 'build'], { cwd: treeDir, encoding: 'utf8', env, timeout: 600000 });
  return b.status;
}
for (const site of sites) {
  const path = join(treeDir, site.file);
  const orig = readFileSync(path, 'utf8');
  const count = orig.split(site.find).length - 1;
  const tests = site.tests ?? testsFor(site.file);
  if (count !== 1) { const r = { id: site.id, error: `find occurs ${count} times` }; appendFileSync(outFile, JSON.stringify(r) + '\n'); console.log(site.id, 'ERROR', r.error); continue; }
  if (tests.length === 0) { const r = { ...site, tests, outcome: 'survived (no tests import module)' }; appendFileSync(outFile, JSON.stringify(r) + '\n'); console.log(site.id, 'NO TESTS'); continue; }
  const line = orig.slice(0, orig.indexOf(site.find)).split('\n').length;
  let r, buildStatus;
  try {
    writeFileSync(path, orig.replace(site.find, site.replace));
    if (site.build) buildStatus = build();
    r = spawnSync('nice', ['-n', '19', 'node_modules/.bin/vitest', 'run', '--maxWorkers=4', ...tests], { cwd: treeDir, encoding: 'utf8', env, timeout: 900000 });
  } finally {
    writeFileSync(path, orig);
  }
  const clean = spawnSync('git', ['diff', '--quiet', '--', site.file], { cwd: treeDir }).status === 0;
  if (site.build) build();
  const out = (r.stdout ?? '') + (r.stderr ?? '');
  const tail = out.split('\n').filter((l) => /Tests |Test Files /.test(l)).join(' | ');
  const failing = [...new Set(out.split('\n').filter((l) => /^\s*(FAIL|×)/.test(l)).map((l) => l.trim()).slice(0, 6))];
  const res = { id: site.id, file: site.file, line, what: site.what, tests, build: !!site.build, buildStatus, outcome: r.status === 0 ? 'survived' : 'killed', exit: r.status, summary: tail, failing, clean };
  appendFileSync(outFile, JSON.stringify(res) + '\n');
  console.log(site.id, `${site.file}:${line}`, r.status === 0 ? 'SURVIVED' : 'killed', tail, clean ? '' : 'DIRTY!');
}
