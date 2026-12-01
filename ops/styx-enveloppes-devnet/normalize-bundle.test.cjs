const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalize } = require('./normalize-bundle.cjs');

test('module paths are cut back to their checkout, code is untouched', () => {
  const deployed = [
    '// ../Protocol-01-t7/node_modules/@noble/hashes/utils.js',
    'var require_utils = __commonJS({',
    '  "../Protocol-01-t7/node_modules/@noble/hashes/utils.js"(exports) {',
    '// ../Styx-devnet-enveloppes-20261129/packages/pool-core/src/mirror/index.ts',
    '  "../Protocol-01-t7/packages/pool-core/node_modules/x/a.js"(exports, module2) {',
    '  "../Protocol-01-t7/node_modules/y/b.js"() {',
    'const s = "../keep/node_modules/z";',
  ].join('\n');
  const rebuilt = [
    '// ../../../../Protocol-01-t7/node_modules/@noble/hashes/utils.js',
    'var require_utils = __commonJS({',
    '  "../../../../Protocol-01-t7/node_modules/@noble/hashes/utils.js"(exports) {',
    '// packages/pool-core/src/mirror/index.ts',
    '  "../../../../Protocol-01-t7/packages/pool-core/node_modules/x/a.js"(exports, module2) {',
    '  "../../../../Protocol-01-t7/node_modules/y/b.js"() {',
    'const s = "../keep/node_modules/z";',
  ].join('\n');
  assert.equal(normalize(deployed), normalize(rebuilt));
  assert.match(normalize(deployed), /^\/\/ node_modules\/@noble\/hashes\/utils\.js$/m);
  assert.match(normalize(deployed), /^ {2}"packages\/pool-core\/node_modules\/x\/a\.js"\(exports, module2\) \{$/m);
  assert.match(normalize(deployed), /^const s = "\.\.\/keep\/node_modules\/z";$/m);
});

test('a change outside the paths still changes the result', () => {
  const a = '// ../a/node_modules/x.js\nvar x = 1;';
  const b = '// ../b/node_modules/x.js\nvar x = 2;';
  assert.notEqual(normalize(a), normalize(b));
  assert.equal(normalize(a), normalize('// ../../c/node_modules/x.js\nvar x = 1;'));
});
