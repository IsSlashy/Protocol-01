// The sha256 of an esbuild bundle with its module paths made independent of where the build ran (build-relay.sh).
// esbuild writes each module's path relative to the working directory twice: in a `// <path>` comment line and as the
// key of its CommonJS or lazy ESM wrapper (`  "<path>"(exports, module) {`). Both are cut back to the path inside the
// checkout that holds the module (from its node_modules, packages, ops, apps or services folder). Nothing else changes.
const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');

const inside = /^(?:\.\.\/)+(?:[^/\s"]+\/)*?(?=(?:node_modules|packages|ops|apps|services)\/)/;

function normalize(text) {
  return text.split('\n').map(line => {
    const comment = /^\/\/ (\.\.\/\S+)$/.exec(line);
    if (comment) return '// ' + comment[1].replace(inside, '');
    const wrapper = /^( {2}")(\.\.\/[^"\s]+)("\((?:exports(?:, module\d*)?)?\) \{)$/.exec(line);
    if (wrapper) return wrapper[1] + wrapper[2].replace(inside, '') + wrapper[3];
    return line;
  }).join('\n');
}

if (require.main === module) {
  process.stdout.write(createHash('sha256').update(normalize(readFileSync(process.argv[2], 'utf8'))).digest('hex'));
}
module.exports = { normalize };
