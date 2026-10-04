import { defineConfig } from 'vitest/config';

/**
 * The client core against the real programs on litesvm (test/litesvm). Needs
 * P01_LITESVM_BRIDGE (tools/litesvm-bridge, built), P01_ZK_SO and
 * P01_VERIFIER_V2_SO; it fails, never skips, when one is missing.
 */
export default defineConfig({
  test: {
    include: ['test/litesvm/**/*.test.ts'],
    environment: 'node',
    pool: 'forks',
    fileParallelism: false,
    maxWorkers: 1,
    minWorkers: 1,
    testTimeout: 900_000,
    hookTimeout: 300_000,
  },
});
