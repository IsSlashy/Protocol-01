import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attack } from './attack.mjs';
import { addr, CFG, chain } from './fixture.mjs';
import { b58encode, fromRpc } from './model.mjs';
import { cached, localSource, rpcSource } from './source.mjs';
import { score } from './score.mjs';
import { split } from './views.mjs';
import { runAttack, refuseTruth } from '../receiver-forensics.mjs';

const T = 1_800_000_000;
/** A crowd of depositors, each funded by its own wallet from an exchange hub. */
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
const run = async (c, held, viewpoint = 'receiver') => attack({ viewpoint, held, source: localSource(c.records), cfg: CFG });
const scoreOne = (r, owners, tc) => score([r], { owners, cases: { [r.case]: tc } });

test('positive control: a plain transfer from a depositor to the receiver names the sender (direct)', async () => {
  const c = chain(); const owners = crowd(c);
  const sig = c.transfer(addr('dep2'), addr('R'), 3e8, T);
  const r = await run(c, { case: 'plain', txs: [sig], self: [addr('R')], amount: 3e8 });
  const [s] = scoreOne(r, owners, { sender: 'W2' });
  assert.equal(s.cls, 'named');
  assert.ok(s.structuralEvidence.some((e) => e.startsWith('direct:')));
});

test('positive control: a payment paid from an address the sender funded is named (funding walk)', async () => {
  const c = chain(); const owners = crowd(c);
  const eph = addr('eph'); c.transfer(addr('wallet4'), eph, 1e8, T - 600);
  const sig = c.spendBy(eph, T, addr('R'));
  const r = await run(c, { case: 'fund', txs: [sig], self: [addr('R')] });
  owners[eph] = 'W4';
  const [s] = scoreOne(r, owners, { sender: 'W4' });
  assert.equal(s.cls, 'named');
  assert.ok(s.structuralEvidence.some((e) => e.startsWith('funding:') || e.startsWith('direct:')));
});

test('positive control: the 2026-08-18 shape (buyer pays the hub just before the hub funds the payer) names the buyer', async () => {
  const c = chain(); const owners = crowd(c);
  const hub = addr('float');
  for (let i = 0; i < 4; i++) c.transfer(hub, addr(`other-eph${i}`), 1e8, T - 3000 + i);
  c.transfer(addr('wallet1'), hub, 1_003_000_000, T - 101);
  const eph = addr('eph1'); c.transfer(hub, eph, 1e9, T - 100);
  const sig = c.spendBy(eph, T, addr('R'));
  const r = await run(c, { case: 'hub', txs: [sig], self: [addr('R')] });
  const side = r.sides.before;
  const named = side.ranked.find((e) => e.addr === addr('wallet1'));
  assert.ok(named && named.evidence.structural.some((e) => e.startsWith('relayer:')), 'the relayer method names the buyer');
  owners[eph] = 'W1';
  assert.equal(scoreOne(r, owners, { sender: 'W1' })[0].cls, 'named');
});

test('a relayed payment with nothing user-specific links no one (not separable)', async () => {
  const c = chain(); const owners = crowd(c);
  for (let i = 0; i < 3; i++) c.poolTx(addr('relayer'), T - 5000 + i);
  const sig = c.poolTx(addr('relayer'), T);
  const r = await run(c, { case: 'clean', txs: [sig], self: [addr('R')], amount: 4e8, fee: 1e6 });
  const [s] = scoreOne(r, owners, { sender: 'W3' });
  assert.equal(s.structuralLink, false);
  assert.equal(r.sides.before.structuralSet, 0);
  assert.equal(s.cls, 'not separable');
  assert.equal(r.sides.before.universe, 6);
});

test('record method: a held record carrying the sender deposit bytes is a link; a clean record is not', async () => {
  const c = chain(); const owners = crowd(c);
  const sig = c.poolTx(addr('relayer'), T);
  const depData = Buffer.from(c.records.find((x) => x.payer === addr('dep5') && x.ixs[0].p !== '11111111111111111111111111111111').ixs[0].d, 'base64');
  const leaky = await run(c, { case: 'leak', txs: [sig], self: [], record: { note: { rho: depData.subarray(16, 48).toString('hex') } } });
  assert.equal(scoreOne(leaky, owners, { sender: 'W5' })[0].cls, 'named');
  const clean = await run(c, { case: 'ok', txs: [sig], self: [], record: { note: { rho: 'ab'.repeat(32), amount: 4e8 } } });
  assert.equal(scoreOne(clean, owners, { sender: 'W5' })[0].structuralLink, false);
});

test('sender viewpoint: the exit recipient that the receiver later pays out to is found only when structurally linked', async () => {
  const c = chain(); const owners = crowd(c);
  const pay = c.poolTx(addr('relayer'), T);
  c.poolTx(addr('relayer'), T + 900, addr('Rwallet'));
  c.poolTx(addr('relayer'), T + 950, addr('stranger1'));
  c.poolTx(addr('relayer'), T + 990, addr('stranger2'));
  owners[addr('Rwallet')] = 'R';
  const r = await run(c, { case: 'snd', txs: [pay], self: [addr('dep0')], amount: 4e8 }, 'sender');
  const [s] = scoreOne(r, owners, { receiver: 'R' });
  assert.equal(s.structuralLink, false);
  assert.ok(r.sides.after.universe >= 3);
});

test('the attacker never opens a ground-truth file; the scorer does', async () => {
  const c = chain(); const owners = crowd(c);
  const sig = c.poolTx(addr('relayer'), T);
  const dir = mkdtempSync(join(tmpdir(), 'forensics-'));
  writeFileSync(join(dir, 'chain.json'), JSON.stringify(c.records));
  const scenario = { chain: 'chain.json', public: { cfg: CFG }, cases: [{ id: 'k', receiver: { txs: [sig], self: [] }, sender: { txs: [sig], self: [] }, observer: { txs: [sig] } }], truth: { owners, cases: { k: { sender: 'W1', receiver: 'R' } } } };
  writeFileSync(join(dir, 'scenario.json'), JSON.stringify(scenario));
  const out = split(scenario, join(dir, 'scenario.json'), dir);
  const opened = [];
  const orig = { readFileSync: fs.readFileSync, openSync: fs.openSync, readdirSync: fs.readdirSync, existsSync: fs.existsSync };
  for (const k of Object.keys(orig)) fs[k] = (p, ...a) => { opened.push(String(p)); return orig[k](p, ...a); };
  syncBuiltinESMExports();
  try {
    for (const v of out.views) await runAttack({ view: v });
  } finally { Object.assign(fs, orig); syncBuiltinESMExports(); }
  assert.ok(opened.length >= 9, 'the spy saw the attacker read its views');
  assert.deepEqual(opened.filter((p) => /ground-truth|truth\.json/.test(p)), []);
  assert.throws(() => refuseTruth(out.truth));
  for (const f of ['attack.mjs', 'context.mjs', 'source.mjs', 'walk.mjs', ...['direct', 'funding', 'timing', 'amount', 'fingerprint', 'relayer', 'operator', 'record'].map((m) => `methods/${m}.mjs`)]) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.ok(!/score\.mjs|truth\.json|ground-truth['"`/]/.test(src), `${f} must not reference the scorer or ground truth`);
  }
});

test('rpc source: history paginates to the oldest, is cached on disk, and a rerun sends no request', async () => {
  const sigs = Array.from({ length: 2500 }, (_, i) => ({ signature: `s${2499 - i}`, slot: 2499 - i, blockTime: 2499 - i, err: null }));
  let calls = 0;
  const rpcImpl = async (method, params) => {
    calls++;
    if (method !== 'getSignaturesForAddress') return null;
    const start = params[1].before ? sigs.findIndex((s) => s.signature === params[1].before) + 1 : 0;
    return sigs.slice(start, start + params[1].limit);
  };
  const cacheDir = mkdtempSync(join(tmpdir(), 'fcache-'));
  const h = await rpcSource({ cacheDir, rpcImpl }).history('A');
  assert.equal(h.length, 2500); assert.equal(h[0].sig, 's0'); assert.equal(calls, 3);
  const h2 = await rpcSource({ cacheDir, rpcImpl }).history('A');
  assert.equal(h2.length, 2500); assert.equal(calls, 3);
  const c = cached(cacheDir, async () => null);
  assert.equal(await c('getTransaction', ['x']), null);
});

test('model: getTransaction json is normalized (transfer, compute budget, deltas, close)', () => {
  const k = (n) => addr(n);
  const cb = (b) => b58encode(Uint8Array.from(b));
  const r = {
    slot: 5, blockTime: 9, version: 0,
    transaction: { message: { header: { numRequiredSignatures: 1 }, accountKeys: [k('p'), k('q'), '11111111111111111111111111111111', 'ComputeBudget111111111111111111111111111111'], recentBlockhash: k('bh'), addressTableLookups: [],
      instructions: [{ programIdIndex: 3, accounts: [], data: cb([3, 7, 0, 0, 0, 0, 0, 0, 0]) }, { programIdIndex: 2, accounts: [0, 1], data: cb([2, 0, 0, 0, 100, 0, 0, 0, 0, 0, 0, 0]) }] } },
    meta: { err: null, fee: 5000, computeUnitsConsumed: 300, preBalances: [1000, 50, 1, 1], postBalances: [0, 150, 1, 1], innerInstructions: [], loadedAddresses: { writable: [], readonly: [] } },
  };
  const t = fromRpc('sig', r);
  assert.deepEqual(t.transfers, [{ from: k('p'), to: k('q'), lamports: 100 }]);
  assert.equal(t.cuPrice, 7); assert.equal(t.feePayer, k('p'));
  assert.deepEqual(t.closes, [{ account: k('p'), dest: k('q') }]);
});

test('positive control: the sender wallet that funded the payment fee payer and its own deposits (a hub of one owner) is named', async () => {
  const c = chain(); const owners = crowd(c);
  const S = addr('senderWallet');
  for (let i = 0; i < 3; i++) { const d = addr(`sdep${i}`); c.transfer(S, d, 2e9, T - 6000 + i); c.deposit(d, 1e9, T - 5000 + i * 10); owners[d] = 'S'; }
  owners[S] = 'S';
  const eph = addr('eph');
  c.transfer(S, eph, 5e7, T - 30);
  const sig = c.spendBy(eph, T, addr('R'));
  const r = await run(c, { case: 'hub1', txs: [sig], self: [addr('R')] });
  const [s] = scoreOne(r, owners, { sender: 'S' });
  assert.equal(s.cls, 'named');
  assert.ok(s.structuralEvidence.some((e) => /funded the payment's account/.test(e)));
});

test('observer: the payee an exit pays is public by design, reported apart and never counted as a link', async () => {
  const c = chain(); const owners = crowd(c);
  const sig = c.poolTx(addr('relayer'), T, addr('Rw'));
  owners[addr('Rw')] = 'R';
  const r = await run(c, { case: 'ex', txs: [sig] }, 'observer');
  const rows = scoreOne(r, owners, { sender: 'W1', receiver: 'R' });
  const after = rows.find((x) => x.side === 'after');
  assert.equal(after.cls, 'payee public by design');
  assert.equal(after.structuralLink, false);
  assert.equal(rows.find((x) => x.side === 'before').structuralLink, false);
});

test('model: the payee key of an Ed25519 instruction is read; local balances give deltas and closes', async () => {
  const { ed25519Keys, fromLocal, ED25519 } = await import('./model.mjs');
  const pk = Buffer.alloc(32, 7); const sigB = Buffer.alloc(64, 1); const msg = Buffer.from('statement');
  const head = Buffer.alloc(16); head[0] = 1;
  const off = 16; head.writeUInt16LE(off + 32, 2); head.writeUInt16LE(0xffff, 4); head.writeUInt16LE(off, 6); head.writeUInt16LE(0xffff, 8);
  head.writeUInt16LE(off + 96, 10); head.writeUInt16LE(msg.length, 12); head.writeUInt16LE(0xffff, 14);
  const data = Buffer.concat([head, pk, sigB, msg]);
  assert.deepEqual(ed25519Keys({ program: ED25519, data }), [b58encode(pk)]);
  const t = fromLocal({ sig: 's', slot: 1, unix: 1, ok: true, keys: [addr('a'), addr('buf'), addr('b')], payer: addr('a'), ixs: [],
    bal: { keys: [addr('a'), addr('buf'), addr('b')], pre: [10, 5, 0], post: [9, 0, 6] } });
  assert.deepEqual(t.deltas, { [addr('a')]: -1, [addr('buf')]: -5, [addr('b')]: 6 });
  assert.deepEqual(t.closes, [{ account: addr('buf'), dest: addr('b') }]);
});

test('wp10 mode: flows -> scenario -> receiver, sender and observer views and a truth folder; a clean flow links no one', async () => {
  const { buildWp10Scenario, programsFromDeploy } = await import('./wp10scenario.mjs');
  assert.deepEqual(programsFromDeploy(`zk_shielded: ${'GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c'}\nother 9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin`), ['GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c']);
  const c = chain(); crowd(c);
  for (let i = 0; i < 3; i++) c.poolTx(addr('relayer'), T - 5000 + i);
  const pay = c.poolTx(addr('relayer'), T);
  const dir = mkdtempSync(join(tmpdir(), 'wp10-'));
  writeFileSync(join(dir, 'chain.json'), JSON.stringify(c.records));
  const sc = buildWp10Scenario({ programs: CFG.programs, infra: CFG.infra, chain: 'chain.json', flows: [
    { id: 'F1', kind: 'request', txs: [pay], amount: 4e8, fee: 1e6, sender: { person: 'W2', wallets: [addr('wallet2'), addr('dep2')], txs: [] }, receiver: { person: 'R', wallets: [addr('R')], record: { v: '400000000' } } },
  ] });
  sc.public.cfg = { ...sc.public.cfg, ...CFG };
  writeFileSync(join(dir, 'scenario.json'), JSON.stringify(sc));
  const out = split(sc, join(dir, 'scenario.json'), dir);
  const rows = [];
  for (const v of out.views) rows.push(...score((await runAttack({ view: v })).results, JSON.parse(readFileSync(out.truth, 'utf8'))));
  assert.deepEqual([...new Set(rows.map((r) => r.viewpoint))].sort(), ['observer', 'receiver', 'sender']);
  assert.ok(rows.every((r) => r.structuralLink === false), JSON.stringify(rows.map((r) => [r.viewpoint, r.side, r.cls])));
});
