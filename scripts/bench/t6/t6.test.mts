/**
 * T6 (lane t6): offline tests of the measurement tools. No network: the live reader is fed a made-up chain.
 *   node node_modules/tsx/dist/cli.mjs --test scripts/bench/t6/t6.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gate, goPhrase, GO_ENV, GO_WORDS } from './liveGate.mts';
import {
  b58decode, b58encode, httpRpc, isVjs, pathOf, scan, stageHead, stageHeadBefore, stageWriteOf, statementOf, summarize,
  STAGE_HEAD, PI_B_DEP, PI_T_HI, PI_T_LO, VJS_CONFIG_ACCOUNT, VJS_STAGE_ACCOUNT, type RpcFn, type StageTx,
} from './proofAge.mts';
import { stageWrites } from '../../../packages/pool-core/src/chain/flow.ts';
import { disc, pdas, vpVjs, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import { PUBLIC_FELTS, RECORD_BYTES } from '../../../packages/pool-core/src/constants.ts';
import { PublicKey } from '@solana/web3.js';
import { FLOW_KINDS, FLOW_SET, generate, generateFlows, KINDS } from './records.mts';

const DAY = new Date(2026, 10, 10, 12, 0, 0); // local 2026-11-10

test('the gate is a dry run by default and refuses --live without the founder phrase of the day', () => {
  const phrase = goPhrase(DAY);
  assert.equal(phrase, `${GO_WORDS}-2026-11-10`);
  assert.deepEqual(gate([], {}, DAY), { live: false });
  assert.deepEqual(gate(['--n', '5'], { [GO_ENV]: phrase }, DAY), { live: false });
  assert.ok('refused' in gate(['--live'], {}, DAY));
  assert.ok('refused' in gate(['--live'], { [GO_ENV]: 'yes' }, DAY));
  assert.ok('refused' in gate(['--live'], { [GO_ENV]: `${phrase} ` }, DAY));
  assert.ok('refused' in gate(['--live', '--dry-run'], { [GO_ENV]: phrase }, DAY));
  assert.deepEqual(gate(['--live'], { [GO_ENV]: phrase }, DAY), { live: true });
});

test('a go of another day, or the words without a date, approves nothing', () => {
  assert.ok('refused' in gate(['--live'], { [GO_ENV]: GO_WORDS }, DAY));
  assert.ok('refused' in gate(['--live'], { [GO_ENV]: goPhrase(new Date(2026, 10, 9, 23, 59, 59)) }, DAY));
  assert.ok('refused' in gate(['--live'], { [GO_ENV]: goPhrase(new Date(2026, 10, 11, 0, 0, 0)) }, DAY));
  // the day is the local calendar day, zero padded
  assert.equal(goPhrase(new Date(2027, 0, 5, 0, 0, 1)), `${GO_WORDS}-2027-01-05`);
  assert.deepEqual(gate(['--live'], { [GO_ENV]: goPhrase(new Date(2026, 10, 10, 0, 0, 0)) }, new Date(2026, 10, 10, 23, 59, 59)), { live: true });
});

/** a stage payload as chain/nft.ts stagePayload lays it out: 40 x u64 LE, the row u64, then R_w and two witnesses */
function payloadOf(tLo: bigint, w: bigint, bDep: bigint, row: bigint, fill = 7): Uint8Array {
  const payload = new Uint8Array(PUBLIC_FELTS * 8 + 8 + 32 + 2 * 220);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * fill + 3) & 0xff;
  const dv = new DataView(payload.buffer);
  dv.setBigUint64(PI_T_LO * 8, tLo, true);
  dv.setBigUint64(PI_T_HI * 8, tLo + w, true);
  dv.setBigUint64(PI_B_DEP * 8, bDep, true);
  dv.setBigUint64(PUBLIC_FELTS * 8, row, true);
  return payload;
}
const piecesOf = (payload: Uint8Array, bytes = 300) => stageWrites(ZK_SHIELDED, payload, bytes).map((t) => stageWriteOf(new Uint8Array(t[0].data))!);

test('the stage head round-trips through the real vp_stage_write builder', () => {
  const payload = payloadOf(412_345_678n, 2_250n, 9_876n, 4_242n);
  const ixs = stageWrites(ZK_SHIELDED, payload, 300).map((t) => t[0]);
  assert.ok(ixs.length >= 2, 'several pieces');
  const pieces = ixs.map((ix) => stageWriteOf(new Uint8Array(ix.data))!);
  assert.ok(pieces.every((p) => p !== null));
  // the pieces of one flow do not overlap: their order does not matter
  for (const order of [pieces, [...pieces].reverse()]) {
    const head = stageHead(order)!;
    assert.equal(head.length, STAGE_HEAD);
    assert.deepEqual(statementOf(head), { tLo: 412_345_678n, tHi: 412_345_678n + 2_250n, bDep: 9_876n, row: 4_242n });
  }
  // a missing piece leaves the head uncovered
  assert.equal(stageHead(pieces.filter((p) => p.offset !== 0)), null);
  // other instructions are not stage writes
  assert.equal(stageWriteOf(new Uint8Array(disc('vp_vjs'))), null);
  assert.ok(isVjs(new Uint8Array(disc('vp_vjs'))));
  assert.ok(!isVjs(new Uint8Array(ixs[0].data)));
  assert.throws(() => statementOf(new Uint8Array(STAGE_HEAD - 1)));
  // a stage write whose length field does not match its bytes is not read as one
  const whole = new Uint8Array(ixs[0].data);
  assert.equal(stageWriteOf(whole.subarray(0, whole.length - 1)), null);
  assert.equal(stageWriteOf(Uint8Array.from([...whole, 0])), null);
});

test('the account positions the reader uses are the ones the real vp_vjs builder writes', () => {
  const key = (n: number) => new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? n : 7)));
  const submitter = key(1);
  const era = 3n;
  const [, ix] = vpVjs({
    submitter, pa: { era, queue: key(2), cptable: key(3), nfTree: () => key(4), currentTree: 0 }, g: 0,
    recipient: key(5), buffer: key(6), rentTo: key(8), aggregate: key(9),
  });
  assert.ok(isVjs(new Uint8Array(ix.data)));
  assert.equal(ix.keys[VJS_CONFIG_ACCOUNT].pubkey.toBase58(), pdas.config(era).toBase58());
  assert.equal(ix.keys[VJS_STAGE_ACCOUNT].pubkey.toBase58(), pdas.stage(submitter).toBase58());
});

test('the newest stage write wins: in chain order, and walking back from the pool transaction', () => {
  const old = piecesOf(payloadOf(1_000n, 2_250n, 11n, 1n));
  const fresh = piecesOf(payloadOf(5_000n, 2_250n, 22n, 2n));
  // chain order: old flow (cut before its pool transaction), then the flow that landed
  assert.equal(statementOf(stageHead([...old, ...fresh])!).tLo, 5_000n);
  assert.equal(statementOf(stageHead([...fresh, ...old])!).tLo, 1_000n, 'stageHead takes chain order: the last write wins');
  // the walk back meets the newest first and must still answer the landed flow's statement
  const tx = (pieces: typeof old, o: Partial<StageTx> = {}): StageTx => ({ failed: false, vjs: false, pieces, ...o });
  const walk = [...[...fresh].reverse().map((p) => tx([p])), ...[...old].reverse().map((p) => tx([p]))];
  assert.deepEqual(statementOf(stageHeadBefore(walk)!), { tLo: 5_000n, tHi: 7_250n, bDep: 22n, row: 2n });
  // a re-stage of the same flow (the 9123 retry) rewrites the whole stage: the newer one wins
  const restaged = piecesOf(payloadOf(5_000n, 2_250n, 22n, 3n));
  assert.equal(statementOf(stageHeadBefore([tx(restaged), tx(fresh), tx(old)])!).row, 3n);
  // the walk ends at the previous pool transaction: an uncovered head stays unread, it never borrows older bytes
  const partial = fresh.filter((p) => p.offset !== 0);
  assert.equal(stageHeadBefore([tx(partial), tx([], { vjs: true }), tx(old)]), null);
  // a transaction that could not be read hides what it wrote: unread, not guessed
  assert.equal(stageHeadBefore([tx(partial), tx([], { unreadable: true }), tx(old)]), null);
  assert.equal(statementOf(stageHeadBefore([tx(fresh), tx([], { unreadable: true })])!).tLo, 5_000n, 'covered before the unreadable one');
  // overlapping writes that only cover the head together: each byte is the newest write of that byte. The newer write
  // holds bytes 300 and up (the row index sits at 320), the older one the whole stage: T_LO is the older, the row the newer
  const newTail = restaged.filter((p) => p.offset === 300);
  assert.equal(newTail.length, 1);
  assert.deepEqual(statementOf(stageHeadBefore([tx(newTail), tx(old)])!), { tLo: 1_000n, tHi: 3_250n, bDep: 11n, row: 3n });
});

test('a failed stage write is skipped: it wrote nothing', () => {
  const landed = piecesOf(payloadOf(5_000n, 2_250n, 22n, 2n));
  const failedNewer = piecesOf(payloadOf(9_000n, 2_250n, 99n, 9n));
  const tx = (pieces: typeof landed, failed: boolean): StageTx => ({ failed, vjs: false, pieces });
  assert.equal(statementOf(stageHeadBefore([tx(failedNewer, true), tx(landed, false)])!).tLo, 5_000n);
  // a failed transaction that carries a vp_vjs is no boundary either
  assert.equal(statementOf(stageHeadBefore([{ failed: true, vjs: true, pieces: [] }, tx(landed, false)])!).tLo, 5_000n);
});

test('the path class: below E only an immediate send, and E has no default', () => {
  assert.equal(pathOf(0n, 750n), 'immediate');
  assert.equal(pathOf(749n, 750n), 'immediate');
  assert.equal(pathOf(750n, 750n), 'either');
  assert.equal(pathOf(2_100n, 750n), 'either');
  assert.equal(pathOf(600n, 500n), 'either');
  assert.equal(pathOf(499n, 500n), 'immediate');
  assert.throws(() => pathOf(10n, 0n));
  // @ts-expect-error the epoch is required
  assert.throws(() => pathOf(10n));
});

test('base58 matches a known key, both ways', () => {
  const k = ZK_SHIELDED.toBase58();
  assert.deepEqual(b58decode(k), ZK_SHIELDED.toBytes());
  assert.equal(b58encode(ZK_SHIELDED.toBytes()), k);
  assert.deepEqual(b58decode('1112'), Uint8Array.from([0, 0, 0, 1]));
  assert.equal(b58encode(Uint8Array.from([0, 0, 0, 1])), '1112');
  assert.throws(() => b58decode('0'));
});

/* ---------------- a made-up chain for the reader ---------------- */

const POOL = ZK_SHIELDED.toBase58();
const STAGE = 'Stage11111111111111111111111111111111111111';
const CONFIG = 'Config1111111111111111111111111111111111111';
const OTHER = 'Other11111111111111111111111111111111111111';

/** a v2 config account as paramsFromConfig reads it: E at P(11), W at P(12), no doors */
function configBytes(epochSlots: number, windowSlots: number): Uint8Array {
  const b = new Uint8Array(912);
  b.set(new TextEncoder().encode('P1V2CFG'), 0);
  const dv = new DataView(b.buffer);
  dv.setBigUint64(48 + 8 * 8, 300n, true);
  dv.setBigUint64(48 + 8 * 11, BigInt(epochSlots), true);
  dv.setBigUint64(48 + 8 * 12, BigInt(windowSlots), true);
  return b;
}

interface FakeTx { sig: string; slot: number; failed?: boolean; kind: 'vjs' | 'stage' | 'deposit'; data?: Uint8Array[] }
/** a chain as a list of transactions, OLDEST FIRST; the RPC answers newest first, as a node does */
function fakeChain(txs: FakeTx[], cfg: Uint8Array, o: { failAt?: number; missing?: string[]; hideSigErr?: boolean } = {}) {
  const calls: { method: string; params: unknown[] }[] = [];
  const json = (t: FakeTx) => {
    const accountKeys = [OTHER, CONFIG, STAGE, POOL];
    // the pool instruction's accounts: index VJS_CONFIG_ACCOUNT -> CONFIG, index VJS_STAGE_ACCOUNT -> STAGE
    const accounts = Array.from({ length: VJS_STAGE_ACCOUNT + 1 }, () => 0);
    accounts[VJS_CONFIG_ACCOUNT] = 1;
    accounts[VJS_STAGE_ACCOUNT] = 2;
    const datas = t.kind === 'vjs' ? [new Uint8Array(disc('vp_vjs'))] : t.kind === 'stage' ? t.data! : [new Uint8Array(disc('vp_deposit'))];
    return {
      slot: t.slot, blockTime: 1_760_000_000 + t.slot, meta: { err: t.failed ? { InstructionError: [0, 'Custom'] } : null },
      transaction: { message: { accountKeys, instructions: datas.map((d) => ({ programIdIndex: 3, accounts, data: b58encode(d) })) } },
    };
  };
  const named = (t: FakeTx, address: string) => address === POOL || (address === STAGE && t.kind !== 'deposit');
  const rpc: RpcFn = async (method, params) => {
    calls.push({ method, params });
    if (o.failAt !== undefined && calls.length > o.failAt) throw new Error(`${method}: HTTP 503 after 5 tries`);
    if (method === 'getSignaturesForAddress') {
      const [address, opt] = params as [string, { limit: number; before?: string }];
      let list = [...txs].reverse().filter((t) => named(t, address));
      if (opt.before) { const i = list.findIndex((t) => t.sig === opt.before); list = i < 0 ? [] : list.slice(i + 1); }
      return list.slice(0, opt.limit).map((t) => ({ signature: t.sig, err: t.failed && !o.hideSigErr ? {} : null }));
    }
    if (method === 'getTransaction') {
      const sig = (params as [string])[0];
      if (o.missing?.includes(sig)) return null;
      const t = txs.find((x) => x.sig === sig);
      return t ? json(t) : null;
    }
    if (method === 'getAccountInfo') return { value: { data: [Buffer.from(cfg).toString('base64'), 'base64'] } };
    throw new Error(`unexpected ${method}`);
  };
  return { rpc, calls };
}
const stageData = (payload: Uint8Array) => stageWrites(ZK_SHIELDED, payload, 300).map((t) => new Uint8Array(t[0].data));
/** one flow's transactions, oldest first: its stage writes (one transaction each), then its pool transaction */
function flowTxs(name: string, slot: number, payload: Uint8Array, o: { noVjs?: boolean; vjsFailed?: boolean } = {}): FakeTx[] {
  const out: FakeTx[] = stageData(payload).map((d, i) => ({ sig: `${name}-s${i}`, slot: slot - 2, kind: 'stage' as const, data: [d] }));
  if (!o.noVjs) out.push({ sig: `${name}-vjs`, slot, kind: 'vjs', failed: o.vjsFailed });
  return out;
}
const deposits = (name: string, n: number, slot: number): FakeTx[] => Array.from({ length: n }, (_, i) => ({ sig: `${name}-d${i}`, slot: slot + i, kind: 'deposit' as const }));

test('the reader: --n counts pool transactions, paging past deposits and failed ones', async () => {
  const chain: FakeTx[] = [
    ...flowTxs('a', 10_700, payloadOf(10_000n, 2_250n, 5n, 1n)),
    ...deposits('x', 1_200, 11_000), // more than one page of other transactions
    ...flowTxs('b', 13_100, payloadOf(13_000n, 2_250n, 6n, 2n)),
    ...flowTxs('f', 13_400, payloadOf(13_300n, 2_250n, 7n, 3n), { vjsFailed: true }),
    ...deposits('y', 3, 13_500),
    ...flowTxs('c', 14_800, payloadOf(14_000n, 2_250n, 8n, 4n)),
  ];
  const { rpc } = fakeChain(chain, configBytes(750, 2_250));
  const r = await scan(rpc, 3);
  assert.equal(r.ended, 'n-reached');
  assert.deepEqual(r.rows.map((x) => x.sig), ['c-vjs', 'b-vjs', 'a-vjs']);
  assert.deepEqual(r.rows.map((x) => x.ageSlots), [800, 100, 700]);
  assert.deepEqual(r.rows.map((x) => x.path), ['either', 'immediate', 'immediate']);
  assert.ok(r.rows.every((x) => x.consistent && x.epochSlots === 750 && x.windowSlots === 2_250));
  assert.equal(r.failedSkipped, 1, 'the failed pool transaction is not a payment');
  assert.ok(r.notPool >= 1_203, 'deposits and stage writes are looked at and not counted');
  // fewer on chain than asked: every one is read and the scan says the history ended
  const all = await scan(rpc, 50);
  assert.equal(all.ended, 'history-end');
  assert.equal(all.rows.length, 3);
  // the signature budget ends a scan and says so
  const capped = await scan(rpc, 3, { maxSigs: 20 });
  assert.equal(capped.ended, 'max-sigs');
  assert.deepEqual(capped.rows.map((x) => x.sig), ['c-vjs', 'b-vjs']);
  assert.equal(capped.scanned, 20);
  // n is a count of pool transactions: the scan stops at the n-th, inside a page, and looks at nothing after it
  const two = await scan(rpc, 2);
  assert.equal(two.ended, 'n-reached');
  assert.deepEqual(two.rows.map((x) => x.sig), ['c-vjs', 'b-vjs']);
  assert.equal(two.scanned, 12);
  const s = summarize(r.rows);
  assert.deepEqual({ n: s.poolTransactions, i: s.immediateOnly, e: s.either, min: s.ageSlotsMin, med: s.ageSlotsMedian, max: s.ageSlotsMax }, { n: 3, i: 2, e: 1, min: 100, med: 700, max: 800 });
});

test('the reader: a flow cut after its stage writes does not lend its T_LO to the next payment', async () => {
  const chain: FakeTx[] = [
    ...flowTxs('a', 10_700, payloadOf(10_000n, 2_250n, 5n, 1n)),
    ...flowTxs('cut', 12_000, payloadOf(11_900n, 2_250n, 6n, 2n), { noVjs: true }), // abandoned: no pool transaction
    ...flowTxs('b', 13_100, payloadOf(13_000n, 2_250n, 7n, 3n)),
  ];
  // a failed stage write of a newer statement, right before b's pool transaction
  const failed: FakeTx = { sig: 'b-bad', slot: 13_099, kind: 'stage', failed: true, data: stageData(payloadOf(99_000n, 2_250n, 9n, 9n)) };
  chain.splice(chain.length - 1, 0, failed);
  const { rpc } = fakeChain(chain, configBytes(750, 2_250));
  const r = await scan(rpc, 2);
  assert.deepEqual(r.rows.map((x) => [x.sig, x.tLo, x.ageSlots]), [['b-vjs', '13000', 100], ['a-vjs', '10000', 700]]);
  assert.equal(r.stageUnread, 0);
  // the same when only the transaction itself says it failed (a signature list without the err field)
  const failedPool: FakeTx[] = [...chain, ...flowTxs('f', 13_400, payloadOf(13_300n, 2_250n, 8n, 4n), { vjsFailed: true })];
  const quiet = await scan(fakeChain(failedPool, configBytes(750, 2_250), { hideSigErr: true }).rpc, 5);
  assert.deepEqual(quiet.rows.map((x) => [x.sig, x.tLo]), [['b-vjs', '13000'], ['a-vjs', '10000']]);
  assert.equal(quiet.ended, 'history-end');
});

test('the reader: E and W come from the config account, and a statement that does not fit W is set apart', async () => {
  const chain: FakeTx[] = [
    ...flowTxs('a', 10_600, payloadOf(10_000n, 1_500n, 5n, 1n)), // age 600
    ...flowTxs('odd', 12_100, payloadOf(12_000n, 2_250n, 6n, 2n)), // T_HI - T_LO is not this pool's W
  ];
  const e500 = fakeChain(chain, configBytes(500, 1_500));
  const r = await scan(e500.rpc, 5);
  const a = r.rows.find((x) => x.sig === 'a-vjs')!;
  assert.equal(a.epochSlots, 500);
  assert.equal(a.path, 'either', 'age 600 is past E = 500; with a built-in 750 it would read immediate');
  assert.equal(a.consistent, true);
  const odd = r.rows.find((x) => x.sig === 'odd-vjs')!;
  assert.equal(odd.consistent, false);
  assert.deepEqual(summarize(r.rows), { poolTransactions: 2, inconsistent: 1, immediateOnly: 0, either: 1, ageSlotsMin: 600, ageSlotsMedian: 600, ageSlotsMax: 600 });
  assert.equal(e500.calls.filter((c) => c.method === 'getAccountInfo').length, 1, 'the config is read once');
  // the same chain under E = 750 reads the same age as immediate: the class follows the chain's own epoch
  const e750 = await scan(fakeChain(chain, configBytes(750, 1_500)).rpc, 5);
  assert.equal(e750.rows.find((x) => x.sig === 'a-vjs')!.path, 'immediate');
});

test('the reader: an RPC error keeps the rows read so far; an unreadable stage write leaves the row out', async () => {
  const chain: FakeTx[] = [
    ...flowTxs('a', 10_700, payloadOf(10_000n, 2_250n, 5n, 1n)),
    ...flowTxs('b', 13_100, payloadOf(13_000n, 2_250n, 7n, 3n)),
  ];
  const ok = fakeChain(chain, configBytes(750, 2_250));
  const full = await scan(ok.rpc, 2);
  assert.equal(full.rows.length, 2);
  // cut the RPC after the calls the first row needed
  const firstRowCalls = ok.calls.findIndex((c) => c.method === 'getTransaction' && (c.params as [string])[0] === 'b-s0');
  const cut = await scan(fakeChain(chain, configBytes(750, 2_250), { failAt: firstRowCalls + 2 }).rpc, 2);
  assert.equal(cut.ended, 'error');
  assert.match(cut.error!, /HTTP 503/);
  assert.deepEqual(cut.rows.map((x) => x.sig), ['b-vjs']);
  const gap = await scan(fakeChain(chain, configBytes(750, 2_250), { missing: ['b-s0'] }).rpc, 2);
  assert.deepEqual(gap.rows.map((x) => x.sig), ['a-vjs']);
  assert.equal(gap.stageUnread, 1);
});

test('the reader: an uncovered stage never borrows bytes from an earlier flow', async () => {
  const a = flowTxs('a', 10_700, payloadOf(10_000n, 2_250n, 5n, 1n));
  const cut = flowTxs('cut', 12_000, payloadOf(11_900n, 2_250n, 6n, 2n), { noVjs: true });
  const b = flowTxs('b', 13_100, payloadOf(13_000n, 2_250n, 7n, 3n));
  // b's write of offset 0 cannot be read; a flow cut before it left a complete stage behind: b stays unread
  const unreadable = await scan(fakeChain([...a, ...cut, ...b], configBytes(750, 2_250), { missing: ['b-s0'] }).rpc, 5);
  assert.deepEqual(unreadable.rows.map((x) => [x.sig, x.tLo]), [['a-vjs', '10000']]);
  assert.equal(unreadable.stageUnread, 1);
  // b's write of offset 0 failed and the flow before it landed: the walk ends at that flow's pool transaction
  const bFailed = b.map((t) => (t.sig === 'b-s0' ? { ...t, failed: true } : t));
  const bounded = await scan(fakeChain([...a, ...bFailed], configBytes(750, 2_250)).rpc, 5);
  assert.deepEqual(bounded.rows.map((x) => [x.sig, x.tLo]), [['a-vjs', '10000']]);
  assert.equal(bounded.stageUnread, 1);
});

test('the HTTP transport retries 429 and 5xx, and gives up on other errors', async () => {
  const answers = [new Response('', { status: 429 }), new Response('', { status: 503 }), new Response(JSON.stringify({ result: 7 }), { status: 200 })];
  const waits: number[] = [];
  let sent = 0;
  const rpc = httpRpc('http://127.0.0.1:9/never-contacted', { fetchFn: (async () => answers[sent++]) as unknown as typeof fetch, sleep: async (ms) => { waits.push(ms); } });
  assert.equal(await rpc('getSlot', []), 7);
  assert.deepEqual(waits, [500, 1_000]);
  const bad = httpRpc('http://127.0.0.1:9/never-contacted', { fetchFn: (async () => new Response('', { status: 403 })) as unknown as typeof fetch, sleep: async () => {} });
  await assert.rejects(bad('getSlot', []), /HTTP 403/);
  const down = httpRpc('http://127.0.0.1:9/never-contacted', { fetchFn: (async () => new Response('', { status: 502 })) as unknown as typeof fetch, sleep: async () => {}, tries: 3 });
  await assert.rejects(down('getSlot', []), /HTTP 502 after 3 tries/);
  const rpcErr = httpRpc('http://127.0.0.1:9/never-contacted', { fetchFn: (async () => new Response(JSON.stringify({ error: { code: -32000 } }), { status: 200 })) as unknown as typeof fetch, sleep: async () => {} });
  await assert.rejects(rpcErr('getSlot', []), /-32000/);
});

test('the record generator writes records of 1,344 bytes for every kind, none repeated', () => {
  for (const kind of KINDS) {
    const b = generate(kind, 3);
    assert.equal(b.length, 3 * RECORD_BYTES);
    const rows = [0, 1, 2].map((i) => Buffer.from(b.subarray(i * RECORD_BYTES, (i + 1) * RECORD_BYTES)).toString('hex'));
    assert.equal(new Set(rows).size, 3, kind);
  }
});

test('the records of one flow share no tag and no body head, across outputs and retries', () => {
  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
  for (const kind of FLOW_KINDS) {
    const per = FLOW_SET[kind];
    const flows = 4;
    const b = generateFlows(kind, flows);
    assert.equal(b.length, flows * per * RECORD_BYTES, kind);
    for (let f = 0; f < flows; f++) {
      const recs = Array.from({ length: per }, (_, k) => b.subarray((f * per + k) * RECORD_BYTES, (f * per + k + 1) * RECORD_BYTES));
      assert.equal(new Set(recs.map((r) => hex(r.subarray(0, 16)))).size, per, `${kind}: a tag repeats inside one flow`);
      assert.equal(new Set(recs.map((r) => hex(r.subarray(1136, 1144)))).size, per, `${kind}: a body head repeats inside one flow (same value, same pad)`);
      assert.equal(new Set(recs.map((r) => hex(r.subarray(16, 1136)))).size, per, `${kind}: a ciphertext repeats inside one flow`);
    }
  }
  assert.deepEqual(FLOW_SET, { 'self-recoverable-v': 6, request: 6, 'claim-recoverable': 3, static: 2 });
});
