/**
 * The task admin check that the Node server, `vura dev` and the Vite plugin
 * share. A bearer token is compared with `timingSafeEqual` over sha256 digests,
 * so a wrong token takes the same path whatever its length.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const compare = vi.hoisted(() => ({ calls: [] as Array<[number, number]> }));
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    timingSafeEqual: (a: Buffer, b: Buffer) => {
      compare.calls.push([a.length, b.length]);
      return actual.timingSafeEqual(a, b);
    },
  };
});

const { isTaskAdminAuthorized, isTaskAdminRequestAuthorized } = await import('../src/runtime/tasks.js');

const production = { THEN_TASK_SECRET: 'correct-secret', NODE_ENV: 'production' };

describe('isTaskAdminRequestAuthorized', () => {
  beforeEach(() => { compare.calls = []; });

  it('passes the right token and fails a wrong one of the same or another length, each through timingSafeEqual', () => {
    expect(isTaskAdminRequestAuthorized({ authorization: 'Bearer correct-secret' }, '203.0.113.10', production)).toBe(true);
    expect(isTaskAdminRequestAuthorized({ authorization: 'Bearer correct-secreT' }, '203.0.113.10', production)).toBe(false);
    expect(isTaskAdminRequestAuthorized({ authorization: 'Bearer short' }, '203.0.113.10', production)).toBe(false);
    expect(isTaskAdminRequestAuthorized({ authorization: ['Bearer correct-secret'] }, '203.0.113.10', production)).toBe(true);
    expect(compare.calls).toEqual([[32, 32], [32, 32], [32, 32], [32, 32]]);
  });

  it('with a secret, needs the bearer token even from loopback', () => {
    expect(isTaskAdminRequestAuthorized({}, '127.0.0.1', { ...production, NODE_ENV: 'development' })).toBe(false);
    expect(isTaskAdminRequestAuthorized({ authorization: 'correct-secret' }, '127.0.0.1', production)).toBe(false);
  });

  it('without a secret, passes only a loopback request in development or test', () => {
    const dev = { THEN_TASK_SECRET: '', NODE_ENV: 'development' };
    for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) expect(isTaskAdminRequestAuthorized({}, address, dev)).toBe(true);
    expect(isTaskAdminRequestAuthorized({}, '203.0.113.10', dev)).toBe(false);
    expect(isTaskAdminRequestAuthorized({}, '127.0.0.1', { THEN_TASK_SECRET: '', NODE_ENV: 'production' })).toBe(false);
    expect(isTaskAdminRequestAuthorized({}, undefined, dev)).toBe(false);
  });

  it('accepts VURA_TASK_SECRET and falls back to THEN_TASK_SECRET when VURA_TASK_SECRET is empty', () => {
    expect(isTaskAdminRequestAuthorized(
      { authorization: 'Bearer vura-secret' },
      '203.0.113.10',
      { VURA_TASK_SECRET: 'vura-secret', NODE_ENV: 'production' },
    )).toBe(true);
    expect(isTaskAdminRequestAuthorized(
      { authorization: 'Bearer legacy-secret' },
      '203.0.113.10',
      { VURA_TASK_SECRET: '', THEN_TASK_SECRET: 'legacy-secret', NODE_ENV: 'production' },
    )).toBe(true);
    expect(isTaskAdminRequestAuthorized(
      { authorization: 'Bearer wrong-secret' },
      '203.0.113.10',
      { VURA_TASK_SECRET: '   ', THEN_TASK_SECRET: 'legacy-secret', NODE_ENV: 'production' },
    )).toBe(false);
  });

  it('is what isTaskAdminAuthorized answers for a Web Headers', () => {
    process.env.THEN_TASK_SECRET = 'correct-secret';
    try {
      expect(isTaskAdminAuthorized(new Headers({ authorization: 'Bearer correct-secret' }), '10.0.0.1')).toBe(true);
      expect(isTaskAdminAuthorized(new Headers({ authorization: 'Bearer correct-secreT' }), '10.0.0.1')).toBe(false);
      expect(compare.calls).toHaveLength(2);
    } finally {
      delete process.env.THEN_TASK_SECRET;
    }
  });
});
