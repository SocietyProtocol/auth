import { defineConfig } from 'vitest/config';

// Each file starts its own chain, database and servers.
export default defineConfig({
  test: {
    include: ['test/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 90_000,
    maxWorkers: Number(process.env.TEST_WORKERS) || undefined,
  },
});
