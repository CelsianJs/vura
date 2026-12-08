import { availableParallelism } from 'node:os';
import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Full-suite runs intentionally execute several real esbuild/server
    // integrations in parallel. Supported Node versions finish reliably but
    // can exceed Vitest's unit-test-oriented 5s/10s defaults under contention.
    testTimeout: 15_000,
    hookTimeout: 30_000,
    // Most files build with esbuild (itself multi-threaded) or boot servers.
    // Vitest's default of one worker per thread oversubscribes a large machine:
    // with 31 workers on a shared 32-thread host at load average 85, twelve
    // tests timed out, against none at 8 workers. `--maxWorkers` still wins.
    // (`pnpm test -- --maxWorkers=8` does not reach Vitest: it ignores
    // everything after `--`. Use `pnpm test --maxWorkers=8`.)
    maxWorkers: Math.min(8, Math.max(1, availableParallelism() - 1)),
    // Hermetic test collection: agent worktrees live under .claude/worktrees/
    // and contain full repo copies — without this exclude, root `vitest run`
    // (and test:selfhost-audit) would collect and run their test files too.
    // configDefaults.exclude preserves the stock excludes (node_modules,
    // dist, etc.).
    // compiler-native is an unpublished prototype whose tests require a
    // platform-specific .node artifact. Its dedicated build workflow compiles
    // that artifact and runs the parity suite; the public JS release gate must
    // remain hermetic on clean runners where no native package is installed.
    exclude: [
      ...configDefaults.exclude,
      '**/.claude/**',
      'packages/compiler-native/test/**',
      // Self-host audit runs in its own dedicated CI job via
      // `pnpm test:selfhost-audit` (vitest.selfhost.config.mts) so the
      // 4-Node verify matrix does not pack and install all tarballs 4 extra times.
      'tests/self-host-audit/**',
    ],
  },
});
