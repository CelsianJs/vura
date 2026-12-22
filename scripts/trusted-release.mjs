// No dependencies: the publish job must not install or execute project code.
import { createHash } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';

const registry = 'https://registry.npmjs.org/';
const hash = data => createHash('sha256').update(data).digest('hex');
const names = ['contract', 'core', 'compiler', 'cli', 'adapter-cloudflare', 'adapter-lambda', 'adapter-vura', 'vite-plugin']
  .map(suffix => '@celsian/vura-' + suffix).concat('create-vura');

export function validatePlan(plan, tag) {
  const remaining = new Set(names);
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error('Missing stable release tag');
  for (const { name, version } of plan) {
    if (!remaining.delete(name) || tag !== 'v' + version) throw new Error('Unexpected package or version');
  }
  if (remaining.size) throw new Error('Incomplete release batch');
}

function filename({ name, version }) {
  return name.replace('@', '').replace('/', '-') + '-' + version + '.tgz';
}

function checksum(dir, item) {
  const file = join(dir, filename(item));
  if (!lstatSync(file).isFile()) throw new Error('Not a regular package archive');
  const pkg = JSON.parse(execFileSync('tar', ['-xOzf', file, 'package/package.json'], { encoding: 'utf8' }));
  if (pkg.name !== item.name || pkg.version !== item.version || pkg.private ||
      pkg.repository?.url !== 'git+https://github.com/CelsianJs/vura.git') {
    throw new Error('Wrong packed identity: ' + item.name);
  }
  return hash(readFileSync(file)) + '  ' + filename(item) + '\n';
}

export function prepareArchives(plan, pack, env) {
  validatePlan(plan, env.VURA_RELEASE_TAG);
  const dir = env.VURA_RELEASE_ARCHIVES;
  if (!isAbsolute(dir) || !env.GITHUB_OUTPUT || env.ACTIONS_ID_TOKEN_REQUEST_URL) {
    throw new Error('Use an unprivileged preparation job and a fresh absolute output directory');
  }
  mkdirSync(dir, { mode: 0o700 });
  const manifest = plan.map(item => {
    pack(item.pkg, dir);
    return checksum(dir, item);
  }).join('');
  writeFileSync(join(dir, 'SHA256SUMS'), manifest, { flag: 'wx' });
  appendFileSync(env.GITHUB_OUTPUT, 'digest=' + hash(manifest) + '\n');
}

export function verifyArchives(plan, env) {
  validatePlan(plan, env.VURA_RELEASE_TAG);
  const dir = env.VURA_RELEASE_ARCHIVES;
  if (!isAbsolute(dir) || !lstatSync(dir).isDirectory() || readdirSync(dir).length !== plan.length + 1) {
    throw new Error('Invalid archive directory');
  }
  const manifest = readFileSync(join(dir, 'SHA256SUMS'), 'utf8');
  if (hash(manifest) !== env.VURA_RELEASE_DIGEST || plan.map(item => checksum(dir, item)).join('') !== manifest) {
    throw new Error('Release artifact digest mismatch');
  }
  return plan.map(item => join(dir, filename(item)));
}

// npm whoami and collaborator listings authenticate an account, not an OIDC
// publisher. Confirm each existing package's trust before the first upload.
// Discard the grant immediately: npm CLI handles its own OIDC authentication.
export async function preflightTrust(plan, env, request = fetch) {
  validatePlan(plan, env.VURA_RELEASE_TAG);
  if (env.GITHUB_REPOSITORY !== 'CelsianJs/vura' || env.GITHUB_REPOSITORY_ID !== '1178433872' ||
      env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_REF !== 'refs/heads/main' ||
      env.GITHUB_WORKFLOW_REF !== 'CelsianJs/vura/.github/workflows/release.yml@refs/heads/main' ||
      env.RUNNER_ENVIRONMENT !== 'github-hosted' || env.NPM_PROVENANCE !== '1' ||
      env.NPM_TOKEN || env.NODE_AUTH_TOKEN || env.NPM_ID_TOKEN || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ||
      !env.ACTIONS_ID_TOKEN_REQUEST_URL) throw new Error('Expected a token-free trusted release on main');
  const issuer = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  if (issuer.protocol !== 'https:' || !issuer.hostname.endsWith('.actions.githubusercontent.com') ||
      issuer.username || issuer.password || issuer.port) throw new Error('Unexpected Actions issuer');
  issuer.searchParams.set('audience', 'npm:registry.npmjs.org');
  /** @returns {RequestInit} */
  const options = token => ({
    headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(15000),
  });
  for (const { name } of plan) {
    try {
      const response = await request(issuer, options(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN));
      if (!response.ok) throw new Error();
      const { value } = await response.json();
      if (typeof value !== 'string' || !value) throw new Error();
      // Same escapedName representation as npm-package-arg for this allowlist.
      const grant = await request(registry + '-/npm/v1/oidc/token/exchange/package/' + name.replace('/', '%2f'),
        { ...options(value), method: 'POST' });
      await grant.body?.cancel();
      if (grant.status !== 201) throw new Error();
    } catch {
      throw new Error('Cannot confirm npm trusted publishing for ' + name + '; stopping before upload.');
    }
  }
  console.log('npm OIDC exchange confirmed for all nine packages. Publish policy still applies at upload.');
}
