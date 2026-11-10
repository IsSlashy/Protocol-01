/**
 * ops-2026-11-03: the commitment queue and the crank, modelled from the program's rules and the measured flush timing.
 * Pure arithmetic and a seeded simulation, no network. Every input is a flag with its source as the default.
 *
 *   npx tsx scripts/bench/ops/queue-model.mts [--slot-ms 400] [--slots-per-flush 6.5] [--fee 5000] [--days 2]
 *
 * Defaults and sources:
 *   slot-ms 400            mainnet slot time assumed by the program's launch params (mod.rs P_DELAY comment); the ops
 *                          report replaces it by the measured mainnet value (getRecentPerformanceSamples)
 *   slots-per-flush 6.5    median slots between two back-to-back flush transactions of the sequential crank on devnet
 *                          (c01-crank.jsonl 6, c02-crank.jsonl 7; 2026-10-04/05), whose slots were then about 247 ms
 *                          (1.48 s of wall time per flush over 6 slots, c01); the wall time per flush is the robust
 *                          figure: pass --slots-per-flush = wall ms / slot ms for another slot time
 *   fee 5000               lamports per signature (mainnet getFeeForMessage, ops report)
 *   kappa 469              paid to the cranker per flushed leaf (mod.rs KAPPA)
 */
import { planCheckpoint, type CrankGrid } from '../../../packages/pool-core/src/server/crank.ts';
import { flushPlan, idleTree, type TreeStep } from '../../../packages/pool-core/src/server/flushPlan.ts';

const argv = process.argv.slice(2);
const num = (k: string, d: number) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? Number(argv[i + 1]) : d; };
const SLOT_MS = num('slot-ms', 400);
const SPF = num('slots-per-flush', 6.5);
const FEE = num('fee', 5_000);
const DAYS = num('days', 2);
const KAPPA = 469;
const E = 750n; const W = 2_250n; const K = 1_050n;
const SLOTS_DAY = 86_400_000 / SLOT_MS;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296; };
}

// ---- 1. drain capacity: a full queue (1,024 leaves) on an aligned and an unaligned tree ----
const full = flushPlan(idleTree(0n), 1_024n);
const odd = flushPlan(idleTree(1n), 1_024n);
const leavesPerSlot = 1_024 / (full.txs * SPF);
console.log(`drain: 1,024 leaves = ${full.txs} flush transactions aligned, ${odd.txs} from an odd leaf count`);
console.log(`drain rate at ${SPF} slots per flush: ${leavesPerSlot.toFixed(3)} leaves per slot = ${(leavesPerSlot * 1_000 / SLOT_MS).toFixed(2)} per second at ${SLOT_MS} ms; full queue drained in ${(full.txs * SPF).toFixed(0)} slots = ${(full.txs * SPF * SLOT_MS / 1_000).toFixed(0)} s`);
console.log(`max VJS per epoch the drain allows (2 leaves each): ${(leavesPerSlot * Number(E) / 2).toFixed(0)}`);

// ---- 2. the crank's day at a given traffic: rows, flushes, cost ----
const grid: CrankGrid = { firstSlot: 0n, slots: 750n, aimSlots: 60n, lateSlots: 20n, snapSlots: 375n };
function day(vjsPerDay: number, depPerDay: number, seed: number) {
  const rng = mulberry32(seed);
  const slots = Math.round(SLOTS_DAY * DAYS);
  const pV = vjsPerDay / SLOTS_DAY; const pD = depPerDay / SLOTS_DAY;
  const tick = Math.max(1, Math.round(4_000 / SLOT_MS));
  let tree: TreeStep = idleTree(0n); let queued = 0n; let last = 0n; let rowCount = 0n; let rows = 0; let flushTx = 0; let leaves = 0n;
  let busyUntil = 0; let landAt = -1;
  for (let s = 1; s < slots; s++) {
    if (rng() < pV) queued += 2n;
    if (rng() < pD) queued += 1n;
    if (landAt === s) { last = BigInt(s); rowCount = tree.leaves; rows++; landAt = -1; }
    if (s % tick !== 0 || s < busyUntil || landAt >= 0) continue;
    // one tick of createCrank: flush everything queued (one transaction after the other), then plan the row at the
    // slot the flushes end
    let t = s;
    if (queued > 0n) {
      const p = flushPlan(tree, queued);
      flushTx += p.txs; leaves += queued;
      tree = { ...idleTree(tree.leaves + queued) };
      queued = 0n;
      t = s + Math.ceil(p.txs * SPF);
      busyUntil = t;
    }
    const pc = planCheckpoint({ slot: BigInt(t - 1), lastCheckpointSlot: last, E, W, keepAliveSlots: K, rowTree: 0n, rowCount, curTree: 0n, curLeaves: tree.leaves, grid });
    if (BigInt(t - 1) >= pc.at) { landAt = t + 3; busyUntil = t + 3; }
  }
  const perDay = (x: number) => x / DAYS;
  const cost = perDay(rows * FEE + flushTx * FEE - Number(leaves) * KAPPA);
  return { rows: perDay(rows), flushTx: perDay(flushTx), leaves: perDay(Number(leaves)), cost };
}
console.log('\ncrank per day (seeded simulation, grid aim, tick 4 s, rows land 3 slots after the decision):');
console.log('VJS/day | deposits/day | rows/day | flush tx/day | leaves/day | crank lamports/day');
for (const [v, d] of [[0, 0], [10, 10], [100, 50], [1_000, 500], [10_000, 5_000]]) {
  const r = day(v, d, 17);
  console.log(`${v} | ${d} | ${r.rows.toFixed(0)} | ${r.flushTx.toFixed(0)} | ${r.leaves.toFixed(0)} | ${r.cost.toFixed(0)}`);
}

// ---- 3. queue spam: what keeps the queue full, and what the caps bound ----
// DEP_CU_LIMIT: packages/pool-core/src/chain/ix.ts DEPOSIT_CU (364,000 since D36, founder 2026-11-10; was 363,000, and 310,000 before D9)
const DOOR = 5_000_000; const DFEE_BPS = 100; const DEP_CU_PRICE = 1_000; const DEP_CU_LIMIT = 364_000;
const sunkPerDeposit = DOOR * DFEE_BPS / 10_000 + KAPPA + FEE + (DEP_CU_PRICE * DEP_CU_LIMIT) / 1_000_000;
const lockedPerDeposit = DOOR - DOOR * DFEE_BPS / 10_000;
const depositsPerHour = leavesPerSlot * 3_600_000 / SLOT_MS;
console.log(`\nspam: smallest door ${DOOR}, deposit fee ${DFEE_BPS} bps: ${sunkPerDeposit} lamports lost and ${lockedPerDeposit} locked per deposit`);
console.log(`keeping the queue full needs ${depositsPerHour.toFixed(0)} deposits an hour: ${(depositsPerHour * sunkPerDeposit / 1e9).toFixed(3)} SOL lost and ${(depositsPerHour * lockedPerDeposit / 1e9).toFixed(1)} SOL locked per hour`);
for (const tvl of [100, 250, 1_000]) {
  const h = tvl * 1e9 / (depositsPerHour * lockedPerDeposit);
  console.log(`  TVL cap ${tvl} SOL: the cap stops the spam after ${h.toFixed(1)} h, ${(h * depositsPerHour * sunkPerDeposit / 1e9).toFixed(2)} SOL lost; filling the cap blocks every deposit for ${(tvl * DFEE_BPS / 10_000).toFixed(1)} SOL of deposit fees`);
}
const epochMin = Number(E) * SLOT_MS / 60_000;
console.log(`\nL_out per epoch of E = ${E} slots (${epochMin.toFixed(1)} min): drain bound before the spend brake, by reaction time`);
for (const lout of [10, 25, 100]) {
  const by = [15, 30, 60, 120].map((m) => `${m} min: ${lout * (Math.floor(m / epochMin) + 1)} SOL`).join(', ');
  console.log(`  L_out ${lout} SOL: ${by}; honest exit capacity ${(lout * 1_440 / epochMin).toFixed(0)} SOL a day; blocking exits costs about ${(lout * DFEE_BPS / 10_000 * 1_440 / epochMin).toFixed(0)} SOL a day of re-deposit fees`);
}
