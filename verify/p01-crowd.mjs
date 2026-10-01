#!/usr/bin/env node
/**
 * How big was the crowd, at the moment of a spend?
 *
 * ⛔ THIS IS NOT A PROBE, AND THAT IS DELIBERATE.
 *
 * `p01-verify.mjs` answers P1..P11 against a FROZEN record: eight fixtures pin
 * every verdict, and the self-test refuses a probe that no manifest declares —
 * "a new probe must declare its control outcome". Adding a twelfth would
 * invalidate all eight at once, and their recorded RPC responses hold no answer
 * for the requests it would make, so they could not be replayed either. Six days
 * before a demo, destabilising the audit record to add a measurement is a bad
 * trade. So this lives beside it, live-only, and pins nothing.
 *
 * WHAT IT MEASURES, AND WHY IT IS THE NUMBER THAT MATTERS
 * ──────────────────────────────────────────────────────
 * P11 asks whether the buyer's address is findable. On 2026-08-28 it PASSED on a
 * relayed spend. That answer is about NAMES, and it is silent about the other
 * way an analyst identifies a withdrawal: arithmetic on the crowd.
 *
 * The deck argues "the guarantee is a crowd and it is worth nothing at a crowd
 * of one". That sentence is an argument. This makes it a number, read off the
 * chain, that anyone can re-measure:
 *
 *   k(S) = leaves inserted at or before slot S
 *          - notes already spent at or before slot S
 *
 * Both halves come from public data. Leaves are counted by decoding the
 * `LeafInserted` event out of every transaction that touched the tree — the
 * tree is also an account of every SPEND, so counting its signatures alone
 * overcounts, and the event is what separates a deposit from a spend. Spends are
 * counted from the `NullifierRecord` PDAs, which are 41 bytes with the pool at
 * offset 8. A record is dated by its OLDEST signature, the transaction that
 * created it: until 2026-09-23 it was dated by its newest, so any later
 * transaction touching the record moved a spend after the slot it happened in.
 *
 * ⚠️ WHAT k IS NOT. It is a CEILING. A crowd of forty-five means an analyst who
 * knows nothing else has forty-five candidates; it does not survive any channel
 * that partitions the pool. If every one of those notes was deposited minutes
 * before it was spent, timing cuts the ceiling to the handful deposited near
 * this one — which is why the youngest-note age is printed beside it, and why a
 * large k with a young tail is worth less than it looks. The age is given in
 * slots and in seconds from the two transactions' blockTime (not a slot-length
 * guess).
 *
 * Usage:
 *   node verify/p01-crowd.mjs --rpc-env <VAR> --spend <signature>
 *   node verify/p01-crowd.mjs --rpc-env <VAR> --spends <file>   (one signature per line)
 *   node verify/p01-crowd.mjs --rpc-env <VAR> --pool <poolPDA>  (crowd right now)
 *   ... --rpc <url>              the URL on the command line instead of in a variable
 *   ... --json <file>            the numbers as JSON (below)
 *   ... --min-interval-ms <n>    pacing between requests (default 120)
 *   ... --history-cap <n>        stop listing the tree after n signatures (default 5000)
 *
 * --spends walks the tree and the nullifier records ONCE and computes k and the
 * youngest-note age for every spend's slot (about 400 RPC calls in total on
 * today's 1 SOL pool, where one walk per spend cost that much per spend). Every
 * spend must name the same pool.
 *
 * --json: { pool, spends: [{ sig, slot, leaves, spent, k, youngest_age_slots,
 * youngest_age_s }], truncated, unread, rpc } (--pool gives one row with sig and
 * slot null). Written on exit 2 as well, with what was read.
 *
 * Exit codes (2026-09-23): 0 = measured. 2 = could not measure: a tree
 * transaction came back null ("UNREAD <count>"), the tree history hit the cap,
 * the endpoint kept refusing, or any other error. A crowd that could not be read
 * in full is never printed as a smaller crowd.
 *
 * 🚨 The public devnet endpoint throttles this walk. Every request is paced and a
 * rate limit is retried with backoff, then counted: the last line prints the
 * counters per method. Use your own endpoint for a large pool.
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

import { formatCounters, makeRpc, redactUrls, resolveRpcUrl } from './lib/rpc.mjs';

const ZK_SHIELDED = 'GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c';

/** The two pools, and the tree each one inserts into. */
const POOLS = {
  '6NUS4E5PhQLxnYca6mCVGs3HcwXcgF1qEZtzm392jrBS': { label: '1 SOL', tree: 'GGJQwEigkoSk3pzg6eiLtt1cu2kYfCtV5JewNJsMkNdi' },
  HfSsGRgVFJGBiiEtRXrHocNPw5dyTQ78hEZH8GWpXaAG: { label: '0.1 SOL', tree: '43MRQ91VrrxkD2PqV4QXNJG3BUmu8JmbDUTtWt2dYBAU' },
};

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const wholeNumber = (name, fallback) => {
  const raw = flag(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} takes a whole number of 0 or more, got "${raw}"`);
  return n;
};

/** Filled as the run goes, so every exit prints and writes what was read. */
const state = { rpc: null, jsonFile: null, doc: null };

function finish(code) {
  console.log('');
  console.log(formatCounters(state.rpc?.stats?.() ?? {}));
  if (state.jsonFile) {
    try {
      writeFileSync(state.jsonFile, `${JSON.stringify({ ...(state.doc ?? {}), rpc: state.rpc?.stats?.() ?? {} }, null, 2)}\n`);
    } catch (e) {
      console.error(`error: --json could not be written (${e.message})`);
      code = 2;
    }
  }
  process.exit(code);
}

const LEAF_DISC = createHash('sha256').update('event:LeafInserted').digest().subarray(0, 8);
const TX_OPTS = { maxSupportedTransactionVersion: 1 };

async function getTx(rpc, signature) {
  try {
    // [2026-09-23] Cap 1: a version-1 transaction is refused (-32015) under
    // cap 0, and the bench's crowd probes died on exactly that.
    return await rpc('getTransaction', [signature, TX_OPTS]);
  } catch (e) {
    throw new Error(`${e.message} [getTransaction ${signature}]`);
  }
}

/**
 * Every signature of an account, newest to oldest as the RPC gives them,
 * paged to the end.
 *
 * 🚨 PAGING TO THE END MATTERS. `getSignaturesForAddress` returns the newest
 * signature at the top and pages backwards with `before`. Reading one page and
 * calling it a history is the sort-order trap this repository has caught twice; the loop
 * below pages to exhaustion and says so if it hits the cap.
 */
async function allSignatures(rpc, address, cap) {
  const out = [];
  let before;
  for (;;) {
    const page = await rpc('getSignaturesForAddress', [address, before ? { limit: 1000, before } : { limit: 1000 }]);
    if (!page?.length) return { list: out, truncated: false };
    out.push(...page);
    if (out.length >= cap) return { list: out, truncated: true };
    if (page.length < 1000) return { list: out, truncated: false };
    before = page[page.length - 1].signature;
  }
}

const insertsLeaf = (tx) =>
  (tx?.meta?.logMessages ?? []).some((l) => {
    const m = /^Program data: (.+)$/.exec(l);
    if (!m) return false;
    const d = Buffer.from(m[1], 'base64');
    return d.length >= 8 && d.subarray(0, 8).equals(LEAF_DISC);
  });

async function main() {
  const spendArg = flag('--spend');
  const spendsFile = flag('--spends');
  const poolArg = flag('--pool');
  state.jsonFile = flag('--json') ?? null;
  if ([spendArg, spendsFile, poolArg].filter(Boolean).length !== 1) {
    console.error('usage: node verify/p01-crowd.mjs (--rpc-env <VAR> | --rpc <url>) (--spend <sig> | --spends <file> | --pool <pda>) [--json <file>]');
    finish(2);
  }
  const url = resolveRpcUrl({ rpcEnv: flag('--rpc-env'), rpc: flag('--rpc'), fallback: 'https://api.devnet.solana.com' });
  const rpc = makeRpc(url, { minIntervalMs: wholeNumber('--min-interval-ms', 120) });
  state.rpc = rpc;
  const cap = wholeNumber('--history-cap', 5000);

  // ── the spends, their slots and their pool ───────────────────────────────
  const sigs = spendArg
    ? [spendArg]
    : spendsFile
      ? readFileSync(spendsFile, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      : [];
  if (spendsFile && sigs.length === 0) throw new Error(`--spends ${spendsFile}: no signature in the file`);
  const spends = [];
  let pool = poolArg ?? null;
  for (const sig of sigs) {
    const tx = await getTx(rpc, sig);
    if (!tx) throw new Error(`spend not found: ${sig}`);
    const keys = (tx.transaction.message.accountKeys ?? []).map((k) => (typeof k === 'string' ? k : k.pubkey));
    const p = keys.find((k) => POOLS[k]) ?? null;
    if (!p) throw new Error(`this transaction names no known pool: ${sig}`);
    if (pool && pool !== p) throw new Error(`the spends name two pools (${pool}, ${p}); run once per pool`);
    pool = p;
    spends.push({ sig, slot: tx.slot, blockTime: tx.blockTime ?? null });
  }
  if (!POOLS[pool]) throw new Error(`unknown pool: ${pool}`);
  const { label, tree } = POOLS[pool];
  const horizon = spends.length ? Math.max(...spends.map((s) => s.slot)) : null;
  state.doc = { pool, spends: [], truncated: false, unread: 0 };

  console.log(`pool     ${label}  ${pool}`);
  if (spends.length === 1) console.log(`spend    ${spends[0].sig.slice(0, 16)}… at slot ${spends[0].slot}`);
  else if (spends.length > 1) console.log(`spends   ${spends.length}, slots ${Math.min(...spends.map((s) => s.slot))}..${horizon}`);
  else console.log('spend    (none given — measuring the crowd as of now)');
  console.log('');

  // ── leaves inserted, read ONCE up to the newest spend ────────────────────
  const treeSigs = await allSignatures(rpc, tree, cap);
  const leaves = []; // { slot, blockTime }
  let unread = 0;
  for (const s of treeSigs.list) {
    if (horizon !== null && s.slot > horizon) continue;
    if (s.err) continue;
    const tx = await getTx(rpc, s.signature);
    if (!tx) {
      unread += 1;
      continue;
    }
    if (insertsLeaf(tx)) leaves.push({ slot: s.slot, blockTime: s.blockTime ?? tx.blockTime ?? null });
  }
  state.doc.truncated = treeSigs.truncated;
  state.doc.unread = unread;
  if (treeSigs.truncated || unread > 0) {
    console.log(`UNREAD ${unread}`);
    if (unread > 0) console.log(`⛔ ${unread} tree transaction(s) came back null: the leaves they may hold were not counted`);
    if (treeSigs.truncated) console.log(`⛔ the tree history hit the cap (${cap}): older leaves were not counted`);
    console.log('   No crowd is printed: a count from a partial read would be a floor dressed as a number.');
    finish(2);
  }

  // ── notes spent, each dated by the transaction that created its record ───
  const nullifiers = await rpc('getProgramAccounts', [
    ZK_SHIELDED,
    { encoding: 'base64', dataSlice: { offset: 0, length: 0 }, filters: [{ dataSize: 41 }, { memcmp: { offset: 8, bytes: pool } }] },
  ]);
  const spentSlots = [];
  for (const a of nullifiers ?? []) {
    const h = await allSignatures(rpc, a.pubkey, cap);
    if (h.truncated) {
      state.doc.truncated = true;
      console.log(`UNREAD 1`);
      console.log(`⛔ the history of nullifier record ${a.pubkey} hit the cap (${cap}); its creation was not read`);
      finish(2);
    }
    const oldest = h.list[h.list.length - 1];
    if (oldest) spentSlots.push(oldest.slot);
  }

  // ── k for each spend (or now) ────────────────────────────────────────────
  const rows = (spends.length ? spends : [{ sig: null, slot: null, blockTime: null }]).map((sp) => {
    const inWindow = leaves.filter((l) => sp.slot === null || l.slot <= sp.slot);
    const spent = spentSlots.filter((x) => sp.slot === null || x <= sp.slot).length;
    const youngest = inWindow.reduce((y, l) => (y === null || l.slot > y.slot ? l : y), null);
    const ageSlots = youngest && sp.slot !== null ? sp.slot - youngest.slot : null;
    const ageS =
      youngest && sp.slot !== null && Number.isFinite(sp.blockTime) && Number.isFinite(youngest.blockTime)
        ? sp.blockTime - youngest.blockTime
        : null;
    return { sig: sp.sig, slot: sp.slot, leaves: inWindow.length, spent, k: inWindow.length - spent, youngest_age_slots: ageSlots, youngest_age_s: ageS };
  });
  state.doc.spends = rows;

  for (const r of rows) {
    if (rows.length > 1) console.log(`spend ${r.sig.slice(0, 16)}… slot ${r.slot}`);
    console.log(`leaves inserted    ${String(r.leaves).padStart(5)}`);
    console.log(`already spent      ${String(r.spent).padStart(5)}`);
    console.log(`CROWD  k =         ${String(r.k).padStart(5)}   ${r.k <= 1 ? '⛔ a crowd of one hides nobody' : ''}`);
    if (r.youngest_age_slots !== null) {
      const secs = r.youngest_age_s === null ? 'no blockTime' : `${r.youngest_age_s} s`;
      console.log(`youngest note      ${String(r.youngest_age_slots).padStart(5)} slots, ${secs} before the spend`);
      if (r.youngest_age_slots < 9000) {
        console.log('                   ⚠️ under DEFAULT_MIN_AGE_SLOTS (9,000): a note this fresh');
        console.log('                      narrows the crowd by timing whatever k says');
      }
    }
    console.log('');
  }
  console.log(`${rpc.calls()} RPC calls`);
  console.log('');
  console.log('⚠️ k is a CEILING. It is what an analyst has who knows nothing else, and it');
  console.log('   does not survive any channel that partitions the pool — the fee payer, the');
  console.log('   deposit funder, timing. log2(k) bits, and zero at k = 1.');
  finish(0);
}

main().catch((e) => {
  console.error(`error: ${redactUrls(e.message)}`);
  finish(2);
});
