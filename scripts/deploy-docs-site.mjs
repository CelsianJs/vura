#!/usr/bin/env node
// Uploads the built docs site (docs-site/dist) to Vura: vura.io.
//
//   npm --prefix docs-site ci && npm --prefix docs-site run build
//   node scripts/deploy-docs-site.mjs
//
// Needs VURA_TOKEN or a signed-in vura-platform.
//
// The redirects stay in docs-site/vercel.json, where docs:snapshot and
// check-version-redirects keep them. This writes them to docs-site/vura.json.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'docs-site');
const PROJECT = 'd962062c-6e1c-42ff-9087-1169e79e0844';
const CLI = 'vura-platform@0.6.6';

const HEADERS = {
  'Strict-Transport-Security': 'max-age=63072000',
  'Access-Control-Allow-Origin': '*',
};

/**
 * The redirects without those that repeat another one. Vura takes 50 rules, and
 * vercel.json has four for each published version. On Vura `/v/1.2.3/:path*`
 * alone also answers /v/1.2.3, /v/1.2.3/ and a page with a slash at its end.
 */
export function foldRedirects(redirects) {
  const wide = new Map(redirects.filter(({ source }) => source.endsWith('/:path*')).map((rule) => [rule.source, rule]));
  return redirects.filter(({ source, destination, permanent }) => {
    const pages = source.endsWith('/:path*/');
    const rule = wide.get(pages ? source.slice(0, -1) : `${source.replace(/\/$/, '')}/:path*`);
    if (!rule || rule.permanent !== permanent) return true;
    return destination !== (pages ? rule.destination : rule.destination.replace(':path*', ''));
  });
}

/** docs-site/vura.json for this vercel.json. */
export function vuraConfig({ redirects = [] }) {
  return { headers: [{ source: '/(.*)', headers: HEADERS }], redirects: foldRedirects(redirects) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!existsSync(join(SITE, 'dist', 'index.html'))) {
    console.error('There is no docs-site/dist. Run npm --prefix docs-site run build first.');
    process.exit(1);
  }
  const vercel = JSON.parse(readFileSync(join(SITE, 'vercel.json'), 'utf8'));
  writeFileSync(join(SITE, 'vura.json'), `${JSON.stringify(vuraConfig(vercel), null, 2)}\n`);
  const args = ['--yes', CLI, 'deploy', '--cwd', SITE, '--project', PROJECT, '--prod'];
  process.exit(spawnSync('npx', args, { stdio: 'inherit' }).status ?? 1);
}
