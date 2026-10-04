import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // the real-program suite has its own config (vitest.litesvm.config.ts, pnpm test:litesvm)
    exclude: ['test/litesvm/**', '**/node_modules/**'],
    environment: 'node',
    maxWorkers: 4,
    minWorkers: 1,
    testTimeout: 120_000,
  },
});
