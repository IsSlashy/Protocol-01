/**
 * ops-2026-11-03: read-only measurements for the mainnet launch budget, the crank cost and the ALT freeze.
 * Only reads: getVersion, getSlot, getRecentPerformanceSamples, getMinimumBalanceForRentExemption, getFeeForMessage,
 * getAccountInfo, getSignaturesForAddress, getTransaction. No key file is read, nothing is signed or sent.
 *
 *   npx tsx scripts/bench/ops/measure-chain.mts --out <json> [--mainnet <url>] [--devnet <url>] [--crank <pubkey>]
 *     [--alt <pubkey>] [--hours 24] [--sizes 1354117,525653,...]
 */
import { writeFileSync } from 'node:fs';
import { Connection, PublicKey, TransactionMessage } from '@solana/web3.js';
import { pdas } from '../../../packages/pool-core/src/chain/ix.ts';
import { vpCheckpoint, vpFlush } from '../../../packages/pool-core/src/chain/admin.ts';
import { disc } from '../../../packages/pool-core/src/chain/ix.ts';
import { readU64le } from '../../../packages/pool-core/src/felt.ts';

const argv = process.argv.slice(2);
const arg = (k: string, d?: string): string | undefined => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const out = arg('out');
if (!out) throw new Error('--out <json> is required');
const MAINNET = arg('mainnet', 'https://api.mainnet-beta.solana.com')!;
const DEVNET = arg('devnet', 'https://api.devnet.solana.com')!;
const CRANK = new PublicKey(arg('crank', 'FXvkdV6DBfGMSwdKLX7uVh6PKLehZjLgcYquHjnMN57Z')!);
const ALT = new PublicKey(arg('alt', 'AUzwyFpMXPqhYjtN9LjVcGN6oLWZg8MPrbqF5SQ2Akbq')!);
const HOURS = Number(arg('hours', '24'));
const sizes = (arg('sizes', '') ?? '').split(',').map((s) => s.trim()).filter(Boolean).map(Number);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const r: Record<string, unknown> = { at: new Date().toISOString(), mainnetUrl: MAINNET, devnetUrl: DEVNET };

async function retry<T>(f: () => Promise<T>, what: string): Promise<T> {
  for (let a = 0; ; a++) {
    try { return await f(); } catch (e) {
      if (a >= 5) throw new Error(`${what}: ${(e as Error).message}`);
      await sleep(1_000 * 2 ** a);
    }
  }
}

async function slotTime(conn: Connection) {
  const s = await retry(() => conn.getRecentPerformanceSamples(60), 'perf samples');
  const slots = s.reduce((n, x) => n + x.numSlots, 0);
  const secs = s.reduce((n, x) => n + x.samplePeriodSecs, 0);
  return { samples: s.length, slots, secs, msPerSlot: (1_000 * secs) / slots, firstSlot: s[s.length - 1]?.slot, lastSlot: s[0]?.slot };
}

// ---------------- mainnet ----------------
const main = new Connection(MAINNET, 'confirmed');
r.mainnetVersion = await retry(() => main.getVersion(), 'version');
r.mainnetSlot = await retry(() => main.getSlot('finalized'), 'slot');
r.mainnetSlotTime = await slotTime(main);
const rentSizes = [0, 1, 128, 1_000, 10_000, ...sizes];
const rent: Record<string, number> = {};
for (const n of rentSizes) { rent[n] = await retry(() => main.getMinimumBalanceForRentExemption(n), `rent ${n}`); await sleep(150); }
r.mainnetRent = rent;
r.mainnetLamportsPerByte = (rent[1_000] - rent[0]) / 1_000;
// the base fee of the crank's transactions: one signature, no price (getFeeForMessage on a real message shape)
{
  const bh = await retry(() => main.getLatestBlockhash('finalized'), 'blockhash');
  const payer = CRANK;
  const cp = new TransactionMessage({ payerKey: payer, recentBlockhash: bh.blockhash, instructions: vpCheckpoint(payer, 0n, PublicKey.unique(), 0, PublicKey.unique()) }).compileToLegacyMessage();
  const fl = new TransactionMessage({ payerKey: payer, recentBlockhash: bh.blockhash, instructions: vpFlush(payer, 0n, PublicKey.unique(), 0) }).compileToLegacyMessage();
  r.mainnetFeeCheckpointMsg = (await retry(() => main.getFeeForMessage(cp, 'finalized'), 'fee cp')).value;
  r.mainnetFeeFlushMsg = (await retry(() => main.getFeeForMessage(fl, 'finalized'), 'fee flush')).value;
}

// ---------------- devnet ----------------
const dev = new Connection(DEVNET, 'confirmed');
r.devnetVersion = await retry(() => dev.getVersion(), 'version');
r.devnetSlot = await retry(() => dev.getSlot('confirmed'), 'slot');
r.devnetSlotTime = await slotTime(dev);
r.devnetLamportsPerByte = ((await retry(() => dev.getMinimumBalanceForRentExemption(1_000), 'r')) - (await retry(() => dev.getMinimumBalanceForRentExemption(0), 'r0'))) / 1_000;
const cfgAi = await retry(() => dev.getAccountInfo(pdas.config(0n), 'confirmed'), 'config');
if (!cfgAi) throw new Error('devnet era-0 config missing');
const cfg = new Uint8Array(cfgAi.data);
const P = (i: number) => readU64le(cfg, 48 + 8 * i).toString();
const key = (o: number) => new PublicKey(cfg.subarray(o, o + 32));
r.devnetConfig = {
  address: pdas.config(0n).toBase58(), bytes: cfg.length, authority: key(16).toBase58(),
  params: { F: P(1), C_NOTE: P(2), V_MIN: P(3), V_EXIT: P(4), KAPPA: P(5), BOND: P(6), LEASE: P(7), DDEP: P(8), DEXIT: P(9), K: P(10), E: P(11), W: P(12), L_OUT: P(13), L_FEE: P(14), TVL: P(15), DELAY: P(16), CULIM: P(17), CUPRICE: P(18), MIGCAP: P(19), CLAIMS: P(20), NDOORS: P(21) },
  paused: readU64le(cfg, 600).toString(), totalIn: (readU64le(cfg, 608) + (readU64le(cfg, 616) << 64n)).toString(), totalOut: (readU64le(cfg, 624) + (readU64le(cfg, 632) << 64n)).toString(),
  limEpoch: readU64le(cfg, 640).toString(), limPay: readU64le(cfg, 648).toString(), limFee: readU64le(cfg, 656).toString(),
  curTree: readU64le(cfg, 664).toString(), openTrees: readU64le(cfg, 672).toString(), lastCp: readU64le(cfg, 680).toString(), cpCount: readU64le(cfg, 688).toString(),
  vault: key(696).toBase58(), pot: key(728).toBase58(), queue: key(760).toBase58(), cptable: key(792).toBase58(), acc: key(824).toBase58(),
  treasuryShare: readU64le(cfg, 888).toString(), depositFeeBps: readU64le(cfg, 904).toString(),
};
// the checkpoint table: every row's slot and number, so the intervals the crank keeps are measured, not assumed
{
  const k = new Uint8Array((await retry(() => dev.getAccountInfo(key(792), 'confirmed'), 'cptable'))!.data);
  const rows = Number(readU64le(k, 16));
  const list: { number: string; slot: string; ts: string; tree: number; count: number }[] = [];
  for (let i = 0; i < rows; i++) {
    const o = 32 + 64 * i; const dv = new DataView(k.buffer, k.byteOffset + o, 64);
    const number = readU64le(k, o + 24);
    if (number === 0n) continue;
    list.push({ number: number.toString(), slot: readU64le(k, o + 8).toString(), ts: readU64le(k, o + 16).toString(), tree: dv.getUint32(0, true), count: dv.getUint32(4, true) });
  }
  list.sort((a, b) => (BigInt(a.number) < BigInt(b.number) ? -1 : 1));
  r.devnetCheckpointRows = { rows, bytes: k.length, list };
}
{
  const q = new Uint8Array((await retry(() => dev.getAccountInfo(key(760), 'confirmed'), 'queue'))!.data);
  r.devnetQueue = { bytes: q.length, head: readU64le(q, 16).toString(), tail: readU64le(q, 24).toString(), boundary: readU64le(q, 32).toString(), boundaryTree: readU64le(q, 40).toString() };
  const t = new Uint8Array((await retry(() => dev.getAccountInfo(pdas.tree(0n, Number(readU64le(cfg, 664))), 'confirmed'), 'tree'))!.data);
  r.devnetTree = { bytes: t.length, assigned: readU64le(t, 56).toString(), leaves: readU64le(t, 64).toString(), phase: readU64le(t, 816).toString() };
}
// the lookup table the relayer names (P01_V2_ALT): its authority, its freeze state and every address in it
{
  const alt = await retry(() => dev.getAddressLookupTable(ALT), 'alt');
  const v = alt.value;
  r.devnetAlt = v ? {
    address: ALT.toBase58(), authority: v.state.authority?.toBase58() ?? null, deactivationSlot: v.state.deactivationSlot.toString(),
    lastExtendedSlot: v.state.lastExtendedSlot, addresses: v.state.addresses.map((a) => a.toBase58()),
  } : null;
}
// the crank key's transactions over the last HOURS: count by kind (flush, checkpoint, other), fees and CU
{
  const since = Math.floor(Date.now() / 1_000) - HOURS * 3_600;
  const sigs: { signature: string; slot: number; blockTime: number | null; err: unknown }[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await retry(() => dev.getSignaturesForAddress(CRANK, { before, limit: 1_000 }, 'confirmed'), 'sigs');
    for (const s of page) sigs.push({ signature: s.signature, slot: s.slot, blockTime: s.blockTime ?? null, err: s.err });
    if (page.length < 1_000 || (page[page.length - 1].blockTime ?? 0) < since) break;
    before = page[page.length - 1].signature;
    await sleep(300);
  }
  const inWin = sigs.filter((s) => (s.blockTime ?? 0) >= since);
  const dFlush = Buffer.from(disc('vp_flush')).toString('hex'); const dCp = Buffer.from(disc('vp_checkpoint')).toString('hex');
  const txs: { sig: string; slot: number; t: number | null; kind: string; fee: number; cu: number | null; err: boolean; leaves: number | null }[] = [];
  for (const s of inWin) {
    const tx = await retry(() => dev.getTransaction(s.signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 }), 'tx');
    await sleep(120);
    if (!tx) continue;
    const msg = tx.transaction.message;
    const keys = msg.staticAccountKeys;
    let kind = 'other';
    for (const ix of msg.compiledInstructions) {
      if (keys[ix.programIdIndex].toBase58() !== 'GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c') continue;
      const h = Buffer.from(ix.data.subarray(0, 8)).toString('hex');
      kind = h === dFlush ? 'flush' : h === dCp ? 'checkpoint' : 'zk-other';
    }
    // kappa per flushed leaf comes back to the crank: its balance change plus the fee, divided by 469
    const i = keys.findIndex((k) => k.equals(CRANK));
    const delta = i >= 0 && tx.meta ? tx.meta.postBalances[i] - tx.meta.preBalances[i] : 0;
    const fee = tx.meta?.fee ?? 0;
    txs.push({ sig: s.signature, slot: s.slot, t: s.blockTime, kind, fee, cu: tx.meta?.computeUnitsConsumed ?? null, err: !!tx.meta?.err, leaves: kind === 'flush' ? (delta + fee) / 469 : null });
  }
  r.devnetCrank = { key: CRANK.toBase58(), hours: HOURS, since, signaturesRead: sigs.length, inWindow: inWin.length, txs };
}
writeFileSync(out, JSON.stringify(r, null, 1));
console.log(`written ${out}`);
