/**
 * ops-2026-11-03: the mainnet launch budget, pure arithmetic. Every input is a flag whose default names its source;
 * rerun it with the sizes of the builds that will really be deployed (after the proof-shape change).
 *
 *   node --import tsx scripts/bench/ops/launch-budget.mts [--rent-per-byte 5080] [--zk-so 464576] [--verifier-so 523536]
 *     [--buffer 176416] [--frags 8] [--parts 3] [--alt-addresses 19] [--float 100000000] [--crank 50000000]
 *     [--zk-data 0] [--verifier-data 0]
 *
 * Sources of the defaults:
 *   rent-per-byte 5080   mainnet getMinimumBalanceForRentExemption, 2026-11-03 (logs/ops/m01-chain.json: 920 B ->
 *                        5,323,840 = (920 + 128) x 5,080; the same on devnet)
 *   zk-so 464576         zk_shielded --features mainnet built from feat/spend-brake 36d7cf0d, cargo-build-sbf 3.1.9
 *                        (logs/ops/sbf-brake/MANIFEST, 2026-11-03); master 5d2ef286 gives 467,384
 *   verifier-so 523536   p01_stark_verifier_v2, same build (identical bytes on master and on the brake branch)
 *   buffer 176416        BUF_SIZE (programs/zk_shielded/src/value_pool/mod.rs), the verifier buffer of one flow
 *   frags 8, parts 3     the 11 receipts: 8 fragment receipts of 80 B and 3 part receipts of 104 B
 *                        (p01_stark_verifier_v2 receipt_len; 11,988,800 lamports on devnet, MAINNET-BUDGET.md)
 *   alt-addresses 19     the 17 of poolLookupAddresses plus the relayer's stage PDA and the treasury authority
 *                        (ops report, ALT freeze); a table is 56 + 32 n bytes (devnet: 17 -> 600 B)
 *   float, crank         MAINNET-BUDGET.md section 6 (2026-10-06): the relayer float and the crank's first funding,
 *                        both founder items
 *   zk-data, verifier-data  program data bytes when the deploy is NOT exact size (0 = exact: .so + 45)
 * Loader v3 headers: program account 36 B, program data 45 B + the code, deploy buffer 37 B + the code.
 * Pool account sizes: MAINNET-BUDGET.md section 1 (devnet reads of 2026-10-05), config, queue and tree state read again
 * on devnet on 2026-11-03 (m01-chain.json).
 */
const argv = process.argv.slice(2);
const num = (k: string, d: number) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? Number(argv[i + 1]) : d; };
const R = num('rent-per-byte', 5_080);
const ZK = num('zk-so', 464_576);
const VER = num('verifier-so', 523_536);
const BUF = num('buffer', 176_416);
const FRAGS = num('frags', 8);
const PARTS = num('parts', 3);
const ALT_N = num('alt-addresses', 19);
const FLOAT = num('float', 100_000_000);
const CRANK = num('crank', 50_000_000);
const ZK_DATA = num('zk-data', 0);
const VER_DATA = num('verifier-data', 0);

const rent = (bytes: number) => (bytes + 128) * R;
const sol = (l: number) => (l / 1e9).toFixed(4);
const fmt = (l: number) => l.toLocaleString('en-US');

const POOL: [string, number][] = [
  ['config', 920], ['vault', 16], ['fee pot', 24], ['accumulator', 2_624], ['commitment queue', 41_024],
  ['checkpoint table (168 rows)', 10_784], ['tree 0 state', 1_168], ['nullifier tree 0', 224_144], [`address lookup table (${ALT_N} addresses)`, 56 + 32 * ALT_N],
];
const zkData = ZK_DATA || ZK + 45;
const verData = VER_DATA || VER + 45;
const rows: [string, number, number][] = [
  ['zk_shielded program account', 36, rent(36)],
  [`zk_shielded program data (${ZK_DATA ? 'given size' : 'exact size'})`, zkData, rent(zkData)],
  ['p01_stark_verifier_v2 program account', 36, rent(36)],
  [`p01_stark_verifier_v2 program data (${VER_DATA ? 'given size' : 'exact size'})`, verData, rent(verData)],
  ...POOL.map(([n, b]) => [n, b, rent(b)] as [string, number, number]),
  ['one operator buffer', BUF, rent(BUF)],
  ['its lease record', 104, rent(104)],
  ['relayer float (founder item)', 0, FLOAT],
  ['crank first funding (founder item)', 0, CRANK],
];
const total = rows.reduce((a, r) => a + r[2], 0);
console.log(`rent ${R} lamports per byte: (bytes + 128) x ${R}`);
console.log('item | bytes | lamports | SOL');
for (const [n, b, l] of rows) console.log(`${n} | ${b ? fmt(b) : '-'} | ${fmt(l)} | ${sol(l)}`);
console.log(`locked at launch | | ${fmt(total)} | ${sol(total)}`);
const pool = POOL.reduce((a, [, b]) => a + rent(b), 0);
console.log(`  of which pool accounts ${fmt(pool)} (${sol(pool)} SOL), programs ${fmt(rent(36) * 2 + rent(zkData) + rent(verData))}`);
// the deploy of zk_shielded holds its buffer (37 B + code) next to the program data until the CLI closes it
// (measured on devnet 2026-10-06, MAINNET-BUDGET.md section 6); the pool accounts come after both deploys
const zkBuf = rent(ZK + 37); const verBuf = rent(VER + 37);
const programs = rent(36) * 2 + rent(zkData) + rent(verData);
const peak = programs + zkBuf;
console.log(`deploy peak, verifier first then zk_shielded: both programs + the zk deploy buffer ${fmt(zkBuf)} = ${fmt(peak)} (${sol(peak)} SOL); the verifier's own buffer ${fmt(verBuf)} is back before`);
console.log(`the deployer holds at most max(deploy peak, locked at launch) = ${sol(Math.max(peak, total))} SOL, plus the transaction fees of the deploy`);
const receipts = FRAGS * rent(80) + PARTS * rent(104);
console.log(`per flow in flight (returned when it lands): ${FRAGS + PARTS} receipts ${fmt(receipts)}, lease bond 10,000,000, two reservations of 72 B, 2 x (rent ${fmt(rent(72))} + bond 1,000,000)`);
console.log(`a further tree (state + nullifier tree): ${fmt(rent(1_168) + rent(224_144))} (${sol(rent(1_168) + rent(224_144))} SOL); a further operator buffer + lease record: ${fmt(rent(BUF) + rent(104))}`);
console.log(`formulas: program data (code + 45 + 128) x R; deploy buffer (code + 37 + 128) x R; operator buffer (BUF + 128) x R; receipts R x (208 x frags + 232 x parts); ALT (56 + 32 n + 128) x R`);
