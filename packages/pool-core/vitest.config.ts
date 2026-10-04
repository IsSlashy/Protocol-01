import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    maxWorkers: 4,
    minWorkers: 1,
    testTimeout: 120_000,
  },
});
