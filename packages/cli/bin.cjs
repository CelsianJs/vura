#!/usr/bin/env node

const { existsSync } = require('node:fs');
const { register } = require('node:module');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

// On Node 20.0–20.5 the CJS entry runs before the ESM loader is needed
// by Vura. Node has already loaded it for --import or --loader, and
// records --require separately, even if a hook edits NODE_OPTIONS.
const hasStartupHooks = !register && (
  process._preload_modules.length > 0 ||
  process.moduleLoadList.includes('NativeModule internal/modules/esm/loader')
);

const entry = join(__dirname, 'dist', 'bin.js');
if (!existsSync(entry)) {
  console.error('\n  ✘ Vura CLI has not been built yet. Run `pnpm build` from the repository root, then retry.\n');
  process.exit(1);
}

import(pathToFileURL(entry).href).then(({ runCli }) => runCli(hasStartupHooks));
