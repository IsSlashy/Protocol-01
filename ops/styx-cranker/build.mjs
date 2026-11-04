// Bundles the standalone cranker (packages/pool-core/src/server/cranker.ts) into dist/cranker.mjs: one file, Node 22,
// for a second cranker on any machine. It holds no secret of ours: the operator brings a key file and an RPC URL.
// Run from the repository root: node ops/styx-cranker/build.mjs
import { build } from 'esbuild';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
await build({
  entryPoints: [join(here, '..', '..', 'packages', 'pool-core', 'src', 'server', 'cranker.ts')],
  outfile: join(here, 'dist', 'cranker.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'node22', minify: false, legalComments: 'none',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
console.log('built dist/cranker.mjs');
