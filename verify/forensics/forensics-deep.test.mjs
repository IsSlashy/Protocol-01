/**
 * Final-pass forensics (founder points 39, 40, 43, 45): the deep walk through OUR keys, hub correlation,
 * derived keys walked both ways, the bench test-setup label, operator buffer reuse, the history snapshot.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attack } from './attack.mjs';
import { addr, CFG, chain } from './fixture.mjs';
import { localSource, rpcSource } from './source.mjs';
import { score } from './score.mjs';

const T = 1_800_000_000;
const R = addr('relayer'); const BENCH = addr('bench');
const DEEP = { ...CFG, infra: [R, BENCH], ours: [R, BENCH], testSetup: { funders: [BENCH], keys: [R] }, walkDepth: 8, hubFanout: 20 };

function crowd(c, n = 6) {
  const owners = {};
  for (let i = 0; i < n; i++) {
    const w = addr(`wallet${i}`); const d = addr(`dep${i}`);
    c.transfer(addr('exchange'), w, 5e9, T - 9000 + i);
    c.transfer(w, d, 2e9, T - 8000 + i);
    c.deposit(d, 1e9, T - 7000 + i * 10);
    owners[w] = `W${i}`; owners[d] = `W${i}`;
  }
  return owners;
}
/** the sender S: a wallet funded by `funder`, a door address it funds, one deposit */
function sender(c, owners, funder = addr('exchange')) {
  const S = addr('S'); const d = addr('Sdoor');
  c.transfer(funder, S, 5e8, T - 12000); c.transfer(S, d, 2e8, T - 11000); c.deposit(d, 1e8, T - 10000);
  owners[S] = 'S'; owners[d] = 'S';
  return { S, d };
}
const go = (c, held, viewpoint = 'receiver') => attack({ viewpoint, held, source: localSource(c.records), cfg: DEEP });
const one = (r, owners, tc) => score([r], { owners, cases: { [r.case]: tc } })[0];

for (const k of [2, 3, 4]) {
  test(`positive control (point 40): a derived key funded by the sender through ${k} intermediate hops, one of them our relayer, is named`, async () => {
    const c = chain(); const owners = crowd(c);
    c.transfer(addr('operator'), R, 50e9, T - 20000); // the relayer's oldest funder is the operator
    for (let i = 0; i < 30; i++) c.poolTx(R, T - 15000 + i); // and it is busy
    const { S } = sender(c, owners);
    const mid = { 2: [addr('h1'), R], 3: [addr('h1'), R, addr('h3')], 4: [addr('h1'), addr('h2'), R, addr('h3')] }[k];
    const path = [S, ...mid, addr('derived')];
    for (let i = 0; i < path.length - 1; i++) c.transfer(path[i], path[i + 1], 3e8 - i * 1e6, T - 5000 + i * 300);
    const sig = c.spendBy(addr('derived'), T, addr('Rw'));
    const r = await go(c, { case: 'mh', txs: [sig], self: [addr('Rw')], derived: [addr('derived')] });
    const s = one(r, owners, { sender: 'S', control: 'multi-hop' });
    assert.equal(s.cls, 'named', JSON.stringify(s));
    assert.equal(s.structuralLink, true);
    assert.ok(s.structuralEvidence.some((e) => new RegExp(`hops ${k + 1}\\b`).test(e)), JSON.stringify(s.structuralEvidence));
    assert.ok(r.sides.before.perMethod.funding.deepest >= k + 1, 'the deepest walk is reported');
    assert.equal(typeof r.ms, 'number');
  });
}

test('through a foreign hub, an in-flow from the sender matched in amount and time with the hub out-flow to the payer is a link; an unmatched one is not', async () => {
  for (const matched of [true, false]) {
    const c = chain(); const owners = crowd(c); const X = addr('exchange');
    for (let i = 0; i < 25; i++) c.transfer(X, addr(`cust${i}`), 1e8, T - 30000 + i);
    const { S } = sender(c, owners);
    c.transfer(S, X, 1_000_000_000, T - 1500);
    c.transfer(X, addr('payer'), matched ? 998_000_000 : 400_000_000, T - 600);
    const sig = c.spendBy(addr('payer'), T, addr('Rw'));
    const s = one(await go(c, { case: 'hub', txs: [sig], self: [addr('Rw')] }), owners, { sender: 'S' });
    assert.equal(s.structuralLink, matched, JSON.stringify(s));
    if (matched) assert.ok(s.structuralEvidence.some((e) => /correlated through hub/.test(e)));
  }
});

test('point 43: the bench funding the sender and our relayer is labelled test setup, not a link; a sweep into the bench before it funds the relayer is a link', async () => {
  for (const sweep of [false, true]) {
    const c = chain(); const owners = crowd(c);
    const { S } = sender(c, owners, BENCH);
    c.transfer(BENCH, R, 2e9, T - 9500);
    if (sweep) { c.transfer(S, BENCH, 2e8, T - 3000); c.transfer(BENCH, R, 2e8, T - 2000); }
    for (let i = 0; i < 3; i++) c.poolTx(R, T - 5000 + i);
    const sig = c.poolTx(R, T);
    const s = one(await go(c, { case: 'ts', txs: [sig], self: [] }), owners, { sender: 'S' });
    assert.equal(s.structuralLink, sweep, JSON.stringify(s));
    if (!sweep) { assert.equal(s.testSetupPath, true); assert.notEqual(s.cls, 'named'); }
  }
});

test('point 45: a reused operator buffer joins no party; a party named in the buffer history is a link', async () => {
  for (const touched of [false, true]) {
    const c = chain(); const owners = crowd(c); const B = addr('opbuf');
    for (let i = 0; i < 3; i++) c.poolTx(R, T - 5000 + i * 10, null, B);
    if (touched) c.transfer(addr('dep3'), B, 1e6, T - 4000);
    const sig = c.poolTx(R, T, null, B);
    const r = await go(c, { case: 'op', txs: [sig], self: [] });
    assert.equal(one(r, owners, { sender: 'W3' }).structuralLink, touched);
    const op = r.sides.before.perMethod.operator;
    assert.ok(op && /reused by \d+ transactions/.test(op.tried), JSON.stringify(op));
  }
});

test('point 40: a derived key funded by the sender through a hop is named (backward); a claim key that later funds the sender wallet is named (forward)', async () => {
  {
    const c = chain(); const owners = crowd(c); const x = addr('x');
    c.transfer(addr('wallet2'), addr('hx'), 3e8, T - 3000); c.transfer(addr('hx'), x, 2e8, T - 2000);
    const sig = c.poolTx(R, T, x);
    assert.equal(one(await go(c, { case: 'dx', txs: [sig], self: [], derived: [x] }), owners, { sender: 'W2' }).structuralLink, true);
  }
  {
    const c = chain(); const owners = crowd(c); const k = addr('claimkey');
    const sig = c.poolTx(R, T, k);
    c.transfer(k, addr('hk'), 5e7, T + 100); c.transfer(addr('hk'), addr('wallet4'), 4e7, T + 200);
    const s = one(await go(c, { case: 'dk', txs: [sig], self: [], derived: [k] }), owners, { sender: 'W4' });
    assert.equal(s.structuralLink, true, JSON.stringify(s));
    assert.ok(s.structuralEvidence.some((e) => /derived key/.test(e)));
  }
});

test('rpc cache: a new snapshot tag reads the newest history page again; the same tag reads the disk', async () => {
  let calls = 0;
  const rpcImpl = async (m) => { calls++; return m === 'getSignaturesForAddress' ? [{ signature: `s${calls}`, slot: calls, blockTime: calls, err: null }] : null; };
  const dir = mkdtempSync(join(tmpdir(), 'snap-'));
  await rpcSource({ cacheDir: dir, rpcImpl, snapshot: 'one' }).history('X');
  await rpcSource({ cacheDir: dir, rpcImpl, snapshot: 'one' }).history('X');
  assert.equal(calls, 1);
  const h = await rpcSource({ cacheDir: dir, rpcImpl, snapshot: 'two' }).history('X');
  assert.equal(calls, 2);
  assert.equal(h[0].sig, 's2');
});

test('points 39 and 41: an exit or a redemption becomes a receiver-view case aimed at the ORIGINAL sender, its exit wallet and claim key walked as derived keys', async () => {
  const { buildWp10Scenario } = await import('./wp10scenario.mjs');
  const sc = buildWp10Scenario({ programs: CFG.programs, flows: [
    { id: 'x', kind: 'exit', txs: ['s1'], poolTxs: ['s1'], amount: 5, fee: 1, sender: { person: 'R1', wallets: [] }, receiver: { person: 'X1', wallets: ['W'] }, given: ['W'], origin: { person: 'P1', wallets: ['P'] } },
    { id: 'r', kind: 'claim-redeem', txs: ['s2'], amount: 5, sender: { person: 'C1', wallets: [], claimKey: 'K', record: [{ v: 1 }] }, given: ['K'], origin: { person: 'P1', wallets: ['P'] } },
  ] });
  const [x, r] = sc.cases;
  assert.deepEqual(x.receiver.derived, ['W']); assert.deepEqual(x.receiver.self, []); assert.equal(x.sender, undefined);
  assert.deepEqual(r.receiver.derived, ['K']); assert.deepEqual(r.receiver.record, [{ v: 1 }]);
  assert.equal(sc.truth.cases.x.sender, 'P1'); assert.equal(sc.truth.cases.x.receiver, 'R1'); assert.equal(sc.truth.owners.W, 'R1');
  assert.equal(sc.truth.cases.r.sender, 'P1'); assert.equal(sc.truth.owners.P, 'P1');
});

test('amount method: an amount held as a string is compared as a number (the sender stays a candidate)', async () => {
  const c = chain(); const owners = crowd(c);
  const sig = c.poolTx(R, T);
  const r = await go(c, { case: 'amt', txs: [sig], self: [], amount: '400000000', fee: '650000' });
  assert.equal(r.sides.before.perMethod.amount.set, 6);
});

test('our relayer co-named with a later exit payee inside a relayed pool transaction is no link (sender view)', async () => {
  const c = chain(); const owners = crowd(c);
  for (let i = 0; i < 3; i++) c.poolTx(R, T - 5000 + i); // other relayed flows: the relayer's fields are common
  const pay = c.poolTx(R, T);
  c.poolTx(R, T + 120, addr('Rx'));
  owners[addr('Rx')] = 'R';
  const s = one(await go(c, { case: 'rx', txs: [pay], self: [addr('dep0')], amount: 4e8 }, 'sender'), owners, { receiver: 'R' });
  assert.equal(s.structuralLink, false, JSON.stringify(s));
});
