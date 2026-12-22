import { afterEach, expect, it, vi } from 'vitest';
import { resolveConfig, type UserConfig } from 'vite';
import { vuraPlugin } from '../src/index.js';

afterEach(() => vi.unstubAllEnvs());

async function watchFor(server?: UserConfig['server'], command: 'serve' | 'build' = 'serve') {
  const config = await resolveConfig({ configFile: false, envFile: false, logLevel: 'silent', server, plugins: [vuraPlugin()] }, command);
  return config.server.watch;
}
it('selects polling early on macOS only when requested', async () => {
  vi.stubEnv('CHOKIDAR_USEPOLLING', undefined);
  const normal = await watchFor();
  vi.stubEnv('CHOKIDAR_USEPOLLING', '1');
  expect((await watchFor())?.usePolling).toBe(process.platform === 'darwin' ? true : normal?.usePolling);
  expect(await watchFor({ watch: null })).toBeNull();
  expect((await watchFor({ watch: { usePolling: false } }))?.usePolling).toBe(false);
  expect((await watchFor(undefined, 'build'))?.usePolling).not.toBe(true);
  vi.stubEnv('CHOKIDAR_USEPOLLING', '0');
  expect((await watchFor())?.usePolling).toBe(normal?.usePolling);
});
