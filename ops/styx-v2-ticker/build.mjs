// Bundles ticker.ts and its dependencies into dist/ticker.mjs (one file, Node 22). Run from the repository root.
import { build } from 'esbuild';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
await build({
  entryPoints: [join(here, 'ticker.ts')],
  outfile: join(here, 'dist', 'ticker.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'node22', minify: false, legalComments: 'none',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
console.log('built dist/ticker.mjs');
