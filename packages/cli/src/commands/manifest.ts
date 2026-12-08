/**
 * `vura manifest` — Print the route manifest for debugging.
 *
 * Scans the project's src/api/ and src/pages/ directories and prints the
 * discovered routes with their kinds and methods, or with `--json` the whole
 * manifest as JSON alone.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { buildManifest } from '@celsian/vura-core';
import { loadConfig } from '../config-loader.js';
import { plural } from '../plural.js';

export async function manifestCommand(args: string[]): Promise<void> {
  const projectRoot = process.cwd();
  const config = await loadConfig(projectRoot);
  const { root } = config;

  // An empty manifest from the wrong folder looks like a project with no
  // routes. Say so on stderr, which leaves `--json` output parseable.
  if (!config.pages?.dir && !config.api?.dir && !existsSync(join(root, 'src'))) {
    console.error(`  No src/ folder in ${root}. Vura reads routes from src/api/ and src/pages/; run this in the project's root.`);
  }

  // `--json` prints the manifest and nothing else, so it can be piped.
  if (args.includes('--json')) {
    console.log(JSON.stringify(await buildManifest(root, config), null, 2));
    return;
  }

  console.log('\n  Scanning routes...\n');

  const manifest = await buildManifest(root, config);

  // API routes
  if (manifest.api.length > 0) {
    console.log('  API Routes:');
    for (const route of manifest.api) {
      const methods = route.methods.join(', ');
      console.log(`    ${route.kind.padEnd(12)} ${methods.padEnd(20)} ${route.urlPattern}`);
    }
    console.log();
  } else {
    console.log(`  No API routes found in ${config.api?.dir ?? 'src/api'}/\n`);
  }

  // Pages
  if (manifest.pages.length > 0) {
    console.log('  Pages:');
    for (const page of manifest.pages) {
      console.log(`    ${page.mode.padEnd(12)} ${page.urlPattern}`);
    }
    console.log();
  } else {
    console.log(`  No pages found in ${config.pages?.dir ?? 'src/pages'}/\n`);
  }

  console.log(`  Total: ${plural(manifest.api.length, 'API route')}, ${plural(manifest.pages.length, 'page')}`);
  console.log(`  Timestamp: ${manifest.timestamp}\n`);
}
