import { availableParallelism } from 'node:os';
import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 60_000,
    hookTimeout: 60_000,
    maxWorkers: Math.min(8, Math.max(1, availableParallelism() - 1)),
    include: ['tests/self-host-audit/**/*.test.ts'],
    exclude: [...configDefaults.exclude, '**/.claude/**'],
  },
});
