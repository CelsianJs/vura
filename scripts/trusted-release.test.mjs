import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { publishPackages } from './package-list.mjs';
import { prepareArchives, preflightTrust, validatePlan, verifyArchives } from './trusted-release.mjs';

const plan = publishPackages.map(pkg => {
  const { name } = JSON.parse(readFileSync(new URL('../' + pkg + '/package.json', import.meta.url), 'utf8'));
  return { name, version: '1.2.3', pkg };
});
const env = {
  VURA_RELEASE_TAG: 'v1.2.3', GITHUB_REPOSITORY: 'CelsianJs/vura', GITHUB_REPOSITORY_ID: '1178433872',
  GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_WORKFLOW_REF: 'CelsianJs/vura/.github/workflows/release.yml@refs/heads/main',
  RUNNER_ENVIRONMENT: 'github-hosted', NPM_PROVENANCE: '1',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.actions.githubusercontent.com/test?foo=1',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'synthetic',
};

it('requires the same nine package identities and release tag', () => {
  validatePlan(plan, env.VURA_RELEASE_TAG);
  for (const invalid of [plan.slice(1), [...plan, plan[0]], plan.map(p => ({ ...p, version: '1.2.4' })),
    plan.map(p => p.name === 'create-vura' ? { ...p, name: 'other' } : p)]) {
    expect(() => validatePlan(invalid, env.VURA_RELEASE_TAG)).toThrow();
  }
});

it.each([
  ['GITHUB_REF', 'refs/tags/v1.2.3'], ['GITHUB_EVENT_NAME', 'pull_request'],
  ['GITHUB_REPOSITORY_ID', '12'], ['GITHUB_WORKFLOW_REF', 'another.yml'],
  ['GITHUB_REPOSITORY', 'other/vura'], ['RUNNER_ENVIRONMENT', 'self-hosted'],
  ['NPM_TOKEN', 'legacy'], ['NODE_AUTH_TOKEN', 'legacy'], ['NPM_ID_TOKEN', 'other'], ['NPM_PROVENANCE', '0'],
  ['ACTIONS_ID_TOKEN_REQUEST_URL', 'https://actions.githubusercontent.com.invalid/'],
])('refuses a non-release context before issuing requests: %s', async (key, value) => {
  const request = vi.fn();
  await expect(preflightTrust(plan, { ...env, [key]: value }, request)).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});

it('checks every package independently, never follows redirects, and discards grants', async () => {
  const exchanged = [];
  const cancel = vi.fn();
  await preflightTrust(plan, env, async (url, init) => {
    expect(init.redirect).toBe('error');
    if (url instanceof URL) {
      expect(url.searchParams.get('audience')).toBe('npm:registry.npmjs.org');
      expect(init.headers.authorization).toBe('Bearer synthetic');
      return Response.json({ value: 'synthetic-identity' });
    }
    expect(init.method).toBe('POST');
    expect(init.headers.authorization).toBe('Bearer synthetic-identity');
    exchanged.push(url);
    return new Response(new ReadableStream({ cancel }), { status: 201 });
  });
  expect(cancel).toHaveBeenCalledTimes(9);
  expect(exchanged).toEqual(plan.map(({ name }) =>
    'https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/' + name.replace('/', '%2f')));
  expect(exchanged).toContain('https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@celsian%2fvura-core');
});

it.each([401, 403, 404, 500])('stops the batch on registry status %s without echoing the body', async status => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({ value: 'test-identity' }))
    .mockResolvedValueOnce(new Response('not for the logs', { status }));
  await expect(preflightTrust(plan, env, request)).rejects.toThrow(/^Cannot confirm npm trusted publishing for @celsian\/vura-contract; stopping before upload\.$/);
  expect(request).toHaveBeenCalledTimes(2);
});

it('binds the pack job to the tarballs, manifest and metadata before any publication', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'vura-oidc-test-'));
  try {
    const vars = { VURA_RELEASE_ARCHIVES: join(tmp, 'out'), VURA_RELEASE_TAG: env.VURA_RELEASE_TAG, GITHUB_OUTPUT: join(tmp, 'result') };
    const pack = (pkg, dir) => {
      const { name, version } = plan.find(item => item.pkg === pkg);
      mkdirSync(join(tmp, 'package'), { recursive: true });
      writeFileSync(join(tmp, 'package/package.json'), JSON.stringify({
        name, version, repository: { url: 'git+https://github.com/CelsianJs/vura.git' },
      }));
      execFileSync('tar', ['-czf', join(dir, name.replace('@', '').replace('/', '-') + '-' + version + '.tgz'), 'package'], { cwd: tmp });
    };
    expect(() => prepareArchives(plan, pack, { ...env, ...vars })).toThrow('unprivileged');
    prepareArchives(plan, pack, vars);
    const output = readFileSync(vars.GITHUB_OUTPUT, 'utf8');
    expect(output).toMatch(/^digest=[a-f0-9]{64}\n$/);
    vars.VURA_RELEASE_DIGEST = output.trim().split('=')[1];
    const archives = verifyArchives(plan, vars);
    expect(archives).toHaveLength(9);
    expect(() => verifyArchives(plan, { ...vars, VURA_RELEASE_DIGEST: 'a'.repeat(64) })).toThrow();
    writeFileSync(archives[1], readFileSync(archives[0]));
    expect(() => verifyArchives(plan, vars)).toThrow('Wrong packed identity');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
