/**
 * A `~/.vura/credentials` or `.vura/project.json` that is there but cannot be
 * read or parsed is named in a warning; a missing one still just means "not
 * set". Both used to be dropped without a word, so `vura deploy` said "Not
 * authenticated" or "Project not linked" with no hint why.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vuraAdapter } from '../src/index.js';
import type { AdapterBuildContext } from '@celsian/vura-core';

let dir: string;
const saved = { HOME: process.env.HOME, VURA_TOKEN: process.env.VURA_TOKEN, VURA_PROJECT_ID: process.env.VURA_PROJECT_ID };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vura-adapter-unreadable-'));
  process.env.HOME = dir;
  delete process.env.VURA_TOKEN;
  delete process.env.VURA_PROJECT_ID;
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

function buildEnd(options: Parameters<typeof vuraAdapter>[0]): Promise<void> {
  return vuraAdapter(options).buildEnd!({ projectRoot: dir } as AdapterBuildContext) as Promise<void>;
}

describe('vura adapter config files', () => {
  it('warns about a credentials file that does not parse', async () => {
    mkdirSync(join(dir, '.vura'));
    writeFileSync(join(dir, '.vura/credentials'), '{ not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(buildEnd({})).rejects.toThrow('exit 1');
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[vura\] ignoring ~\/\.vura\/credentials: /));
  });

  it('warns about a project link that does not parse', async () => {
    mkdirSync(join(dir, '.vura'));
    writeFileSync(join(dir, '.vura/project.json'), '{ not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(buildEnd({ token: 't' })).rejects.toThrow('exit 1');
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[vura\] ignoring \.vura\/project\.json: /));
  });

  it('names the vura commands that fix a missing login or project link', async () => {
    const error = vi.mocked(console.error);
    await expect(buildEnd({})).rejects.toThrow('exit 1');
    expect(error).toHaveBeenLastCalledWith(expect.stringContaining('Run `vura login` first.'));
    await expect(buildEnd({ token: 't' })).rejects.toThrow('exit 1');
    expect(error).toHaveBeenLastCalledWith(expect.stringContaining('run `vura projects create <name>` in this directory.'));
    expect(error.mock.calls.flat().join('\n')).not.toMatch(/`then /);
  });

  it('says nothing when the files are missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(buildEnd({})).rejects.toThrow('exit 1');
    await expect(buildEnd({ token: 't' })).rejects.toThrow('exit 1');
    expect(warn).not.toHaveBeenCalled();
  });
});
