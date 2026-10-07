// Launch (founder 2026-10-07 points 73 and 74): the v2 variables in one Vercel scope (preview unless 'production' is
// given, which is the main session's step at the push), each value through stdin, never printed. The relay holds no OHTTP gateway key: the worker is the gateway.
//   node scripts/bench/launch/previewEnv.mjs <log> [preview|production]   (preview by default; production only on the go)
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire('D:/Protocol-01-v2/apps/web/package.json');
const { Keypair } = require('@solana/web3.js');
const LOG = process.argv[2];
const TARGET = process.argv[3] === 'production' ? 'production' : 'preview';
const K = 'D:/Protocol-01-HQ/keys/';
const helius = readFileSync('D:/Styx/apps/web/.env.local', 'utf8').match(/^NEXT_PUBLIC_HELIUS_API_KEY=(.*)$/m)[1].replace(/["\r]/g, '').trim();
const pow = readFileSync(K + 'wp10c-pow-secret-devnet-2026-10-06.txt', 'utf8').replace(/[\r\n ]/g, '');
const oh = JSON.parse(readFileSync(K + 'launch-ohttp-gateway-devnet-2026-10-07.public.json', 'utf8'));
const secret = new Set([helius, pow]);
const vars = [
  ['NEXT_PUBLIC_STYX_V2', '1', false],
  ['P01_V2_WORKER_URL', 'https://styx-v2-ticker-production.up.railway.app', false],
  ['P01_V2_RPC_URLS', `https://devnet.helius-rpc.com/?api-key=${helius}`, true],
  // fresh, never funded: it signs nothing in worker mode (v2Service() needs a key)
  ['P01_V2_RELAYER_SECRET_KEY', JSON.stringify([...Keypair.generate().secretKey]), true],
  ['P01_V2_FIRST_SLOT', '507493399', false],
  ['P01_V2_POW_SECRET', pow, true],
  ['P01_V2_ALT', 'AUzwyFpMXPqhYjtN9LjVcGN6oLWZg8MPrbqF5SQ2Akbq', false],
  ['P01_V2_EPOCH_SLOTS', '750', false],
  ['P01_V2_ERA', '0', false],
  ['NEXT_PUBLIC_P01_V2_ERA', '0', false],
  ['NEXT_PUBLIC_P01_V2_OHTTP_RELAY_URL', '/api/v2/ohttp', false],
  ['NEXT_PUBLIC_P01_V2_OHTTP_KEY_CONFIG', oh.keyConfigHex, false],
  ['NEXT_PUBLIC_P01_V2_OHTTP_KEY_PIN', oh.pin, false],
];
const vc = 'C:/Users/Slashy/AppData/Roaming/npm/node_modules/vercel/dist/vc.js';
let out = '';
for (const [name, value, sens] of vars) {
  const r = spawnSync(process.execPath, [vc, 'env', 'add', name, TARGET, sens ? '--sensitive' : '--no-sensitive', '--force', '--yes'], { cwd: 'D:/Protocol-01-v2', input: value, encoding: 'utf8' });
  let t = `${name} rc=${r.status}\n${r.stdout}\n${r.stderr}\n`;
  for (const s of [...secret, value].filter((s) => s.length >= 8 && sens)) t = t.split(s).join('<secret>');
  t = t.split(helius).join('<key>');
  out += t;
  console.log(`${name} rc=${r.status}`);
}
writeFileSync(LOG, out);
