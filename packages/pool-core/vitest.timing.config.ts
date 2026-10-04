import { defineConfig } from 'vitest/config';

/** M8 timing alone: one worker, no file parallelism, run after the main suite (package.json "test"). */
export default defineConfig({
  test: {
    include: ['test-timing/**/*.test.ts'],
    environment: 'node',
    fileParallelism: false,
    maxWorkers: 1,
    minWorkers: 1,
    testTimeout: 900_000,
  },
});
