/**
 * ops-2026-11-03 (ALT freeze): read a lookup table and the value pool it serves, read-only, and check every address
 * against what poolLookupAddresses (chain/ix.ts) expects, by role. Nothing is signed or sent.
 *
 *   node --import tsx scripts/bench/ops/alt-check.mts [--rpc https://api.devnet.solana.com] [--alt <pubkey>] [--era 0]
 *     [--submitter <relayer pubkey>]
 *
 * --alt defaults to P01_V2_ALT of the devnet worker (README.md); --submitter adds the relayer's stage PDA to the list
 * of addresses worth adding before a freeze.
 */
import { Connection, PublicKey } from '@solana/web3.js';
import { pdas, poolLookupAddresses, TREASURY_AUTHORITY, VERIFIER_V2 } from '../../../packages/pool-core/src/chain/ix.ts';

const argv = process.argv.slice(2);
const arg = (k: string, d?: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const conn = new Connection(arg('rpc', 'https://api.devnet.solana.com')!, 'confirmed');
const ALT = new PublicKey(arg('alt', 'AUzwyFpMXPqhYjtN9LjVcGN6oLWZg8MPrbqF5SQ2Akbq')!);
const ERA = BigInt(arg('era', '0')!);
const SUBMITTER = arg('submitter');

async function retry<T>(f: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await f(); } catch (e) { if (i >= 8) throw e; await new Promise((r) => setTimeout(r, 1_500 * (i + 1))); }
  }
}

const alt = (await retry(() => conn.getAddressLookupTable(ALT))).value;
if (!alt) throw new Error('no lookup table at that address');
const cfgAi = await retry(() => conn.getAccountInfo(pdas.config(ERA)));
if (!cfgAi) throw new Error('no value pool config');
const cfg = new Uint8Array(cfgAi.data);
const queue = new PublicKey(cfg.subarray(760, 792));
const cptable = new PublicKey(cfg.subarray(792, 824));
// the table was made when the pool was at some tree t0: find t0 as the tree whose state PDA is at index 9
const at = alt.state.addresses;
let t0 = -1;
for (let t = 0; t < 64 && t0 < 0; t++) if (at[9]?.equals(pdas.tree(ERA, t))) t0 = t;
const nf = new Map<number, PublicKey>();
for (let g = Math.max(0, t0); g < Math.max(0, t0) + 4; g++) {
  const ta = await retry(() => conn.getAccountInfo(pdas.tree(ERA, g)));
  if (ta) nf.set(g, new PublicKey(new Uint8Array(ta.data).slice(24, 56)));
}
const want = poolLookupAddresses({ era: ERA, queue, cptable, currentTree: Math.max(0, t0), nfTree: (g) => nf.get(g) ?? PublicKey.default });
const roles = ['config', 'vault', 'fee pot', 'accumulator', 'commitment queue', 'checkpoint table', 'consumer PDA', 'verifier v2 program', 'instructions sysvar',
  ...[0, 1, 2, 3].map((k) => `tree state ${t0 + k}`), ...[0, 1, 2, 3].map((k) => `nullifier tree ${t0 + k}`)];
const rows = at.map((a, i) => {
  const w = want[i];
  const ok = !!w && a.equals(w);
  const unknown = a.equals(PublicKey.default);
  return { i, role: roles[i] ?? 'extra', address: a.toBase58(), matches: ok, placeholder: unknown, expected: w?.toBase58() ?? null };
});
const sanity = { verifierIsV2: at[7]?.equals(VERIFIER_V2) ?? false };
const addBeforeFreeze = [
  ...rows.filter((r) => r.placeholder).map((r) => `${r.role}: unknown when the table was made (PublicKey.default); a frozen table can never name it`),
  `treasury authority ${TREASURY_AUTHORITY.toBase58()} (named by vp_vjs when the treasury share is on)`,
  SUBMITTER ? `stage PDA of the relayer ${pdas.stage(new PublicKey(SUBMITTER)).toBase58()}` : 'stage PDA of each relayer submitter (pass --submitter)',
];
console.log(JSON.stringify({
  at: new Date().toISOString(), alt: ALT.toBase58(), authority: alt.state.authority?.toBase58() ?? null, frozen: alt.state.authority === undefined,
  deactivationSlot: alt.state.deactivationSlot.toString(), tableMadeAtTree: t0, addresses: at.length, sanity,
  allMatch: rows.every((r) => r.matches), rows, addBeforeFreeze,
}, null, 1));
