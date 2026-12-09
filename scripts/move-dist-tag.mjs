#!/usr/bin/env node
// Points an npm dist-tag at an already-published version on every public
// package, then reads each package's dist-tags back and fails unless all of
// them moved. A release published under `next` moves to `latest` this way.
// It never publishes, and rerunning it is safe. See RELEASING.md.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { publishPackages } from './package-list.mjs';

const root = process.cwd();
const version = process.env.VURA_DIST_TAG_VERSION ?? '';
const distTag = process.env.NPM_DIST_TAG || 'latest';
const dryRun = process.argv.includes('--dry-run') || process.env.VURA_DIST_TAG_DRY_RUN === '1';
// The registry can take a moment to serve a moved tag.
const attempts = Number(process.env.VURA_DIST_TAG_VERIFY_ATTEMPTS ?? 6);
const delayMs = Number(process.env.VURA_DIST_TAG_VERIFY_DELAY_MS ?? 10_000);

function validateVersion(value) {
  const match = value.match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/);
  if (!match || match[4]?.split('.').some((part) => /^0\d+$/.test(part))) {
    throw new Error(`VURA_DIST_TAG_VERSION must be an exact published version without a leading "v"; got ${JSON.stringify(value)}`);
  }
}

// The same rules as publish-packages.mjs.
function validateDistTag(tag) {
  if (!/^[a-z][a-z0-9._-]*$/i.test(tag)) {
    throw new Error(`Invalid npm dist-tag: ${tag}`);
  }
  if (/^v?\d+(\.\d+){0,2}$/.test(tag)) {
    throw new Error(`Refusing semver-looking npm dist-tag: ${tag}`);
  }
}

function npm(args) {
  return spawnSync('npm', args, { cwd: root, encoding: 'utf8', stdio: 'pipe', env: process.env });
}

function errorCode(res) {
  const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  const match = output.match(/\bnpm ERR! code ([A-Z0-9_-]+)\b/i) ?? output.match(/\b(E\d{3}|E[A-Z0-9_-]+)\b/);
  return match?.[1] ?? `exit ${res.status}`;
}

function isPublished(name) {
  const res = npm(['view', `${name}@${version}`, 'version', '--json', '--prefer-online']);
  if (res.status !== 0) return false;
  try {
    return JSON.parse(res.stdout) === version;
  } catch {
    return false;
  }
}

function distTags(name) {
  const res = npm(['view', name, 'dist-tags', '--json', '--prefer-online']);
  if (res.status !== 0) return undefined;
  try {
    const tags = JSON.parse(res.stdout);
    return tags !== null && typeof tags === 'object' && !Array.isArray(tags) ? tags : undefined;
  } catch {
    return undefined;
  }
}

validateVersion(version);
validateDistTag(distTag);

const names = [];
for (const pkg of publishPackages) {
  const packageJson = JSON.parse(await readFile(join(root, pkg, 'package.json'), 'utf8'));
  if (!packageJson.private) names.push(packageJson.name);
}
if (names.length === 0) throw new Error('No public packages found');

// Move nothing unless every package has the version.
const missing = names.filter((name) => !isPublished(name));
if (missing.length > 0) {
  throw new Error(`${version} is not published for: ${missing.join(', ')}. Refusing to move ${distTag} on any package.`);
}

console.log(`Dist-tag plan: ${distTag} -> ${version} on ${names.length} package(s), dry-run=${dryRun ? 'yes' : 'no'}`);
const addFailures = [];
for (const name of names) {
  const current = distTags(name)?.[distTag];
  if (current === version) {
    console.log(`  ${name}: ${distTag} is already ${version}`);
  } else if (dryRun) {
    console.log(`  ${name}: would move ${distTag} from ${current ?? '(none)'} to ${version}`);
  } else {
    console.log(`  ${name}: moving ${distTag} from ${current ?? '(none)'} to ${version}`);
    const res = npm(['dist-tag', 'add', `${name}@${version}`, distTag]);
    if (res.status !== 0) addFailures.push(`${name} (${errorCode(res)})`);
  }
}
if (dryRun) process.exit(0);

let pending = names;
for (let attempt = 1; ; attempt++) {
  pending = pending.filter((name) => distTags(name)?.[distTag] !== version);
  if (pending.length === 0 || attempt >= attempts) break;
  await sleep(delayMs);
}
if (pending.length > 0) {
  const found = pending.map((name) => `${name} (${distTag}=${distTags(name)?.[distTag] ?? 'none'})`);
  const failed = addFailures.length > 0 ? ` npm dist-tag add failed for: ${addFailures.join(', ')}.` : '';
  throw new Error(`${distTag} does not point at ${version} on: ${found.join(', ')}.${failed} Fix the cause and rerun; packages already moved stay moved.`);
}
console.log(`${distTag} points at ${version} on all ${names.length} packages.`);
