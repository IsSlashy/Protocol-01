import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['cjs', 'esm'],
  dts: true,
  clean: true,
  // The registry module (src/service-registry, moved from specter-sdk on
  // 2026-10-16) is ordinary source of this package, so it is bundled with it.
  // These stay as declared runtime deps.
  external: [
    '@solana/web3.js',
    '@noble/curves',
    '@noble/hashes',
    'bs58',
  ],
});
