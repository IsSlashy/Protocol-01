import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// The envelope runtime's own tests (fixed envelopes, V1). pnpm test runs them after the classic suite.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['**/node_modules/**'],
    environment: 'node',
    maxWorkers: 4,
    minWorkers: 1,
    testTimeout: 120_000,
  },
});
