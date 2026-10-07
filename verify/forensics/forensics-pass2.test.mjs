/**
 * Forensics pass 2 (founder points 54 to 56): the test-setup self-sweep label, the guard-decision check, the network
 * (RPC and operator) viewpoint.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attack } from './attack.mjs';
import { addr, CFG, chain } from './fixture.mjs';
import { localSource } from './source.mjs';
import { score } from './score.mjs';
import { summarizeRows } from './summary.mjs';

const T = 1_800_000_000;
const R = addr('relayer');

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

test('point 54: an exit wallet swept back to the sender by our test script is labelled test-setup self-sweep, reported apart; the same transfer unlabelled is a link', async () => {
  for (const labelled of [false, true]) {
    const c = chain(); const owners = crowd(c); const x = addr('exitwallet');
    for (let i = 0; i < 3; i++) c.poolTx(R, T - 5000 + i);
    const sig = c.poolTx(R, T, x);
    const sweep = c.transfer(x, addr('wallet3'), 4e8, T + 900);
    const cfg = { ...CFG, infra: [R], ours: [R], walkDepth: 8, testSetup: { funders: [], keys: [], selfSweeps: labelled ? [{ from: x, to: addr('wallet3'), sig: sweep }] : [] } };
    const r = await attack({ viewpoint: 'observer', held: { case: 'sw', txs: [sig], self: [], derived: [x] }, source: localSource(c.records), cfg });
    const rows = score([r], { owners, cases: { sw: { sender: 'W3', receiver: 'X' } } });
    const before = rows.find((s) => s.side === 'before');
    assert.equal(before.structuralLink, !labelled, JSON.stringify(before));
    assert.equal(before.selfSweepPath, labelled, JSON.stringify(before));
    if (labelled) {
      const sum = summarizeRows([{ ...before, case: 'sw', viewpoint: 'observer' }]);
      assert.equal(sum.blocking.length, 0);
      assert.equal(sum.selfSweep.length, 1);
      assert.equal(sum.selfSweep[0].label, 'test-setup self-sweep');
    }
  }
});

test('pass-2 truth: a WP10d exit becomes an origin case aimed at the original payer, the bench is never a person of P, a bench-only sender is person A', async () => {
  const { normalizeFlow } = await import('./pass2scenario.mjs');
  const bench = addr('bench'); const P = addr('P'); const R2 = addr('R2'); const X2 = addr('X2');
  const exit = normalizeFlow({ id: 'wp10d-exit-R2-X2', kind: 'exit', txs: ['s1'], poolTxs: ['s1'], amount: '1', sender: { person: 'P', wallets: [P, bench], txs: ['d1'] }, receiver: { person: 'R2', wallets: [R2, X2] }, given: [X2] }, { bench });
  assert.deepEqual(exit.origin, { person: 'P', wallets: [P], txs: ['d1'] });
  assert.equal(exit.sender.person, 'R2');
  assert.deepEqual(exit.receiver, { person: 'R2-exit', wallets: [X2] });
  const pay = normalizeFlow({ id: 'wp10d-pay-P-R2', kind: 'request', txs: ['s2'], sender: { person: 'P', wallets: [P, bench], txs: [] }, receiver: { person: 'R2', wallets: [R2] } }, { bench });
  assert.deepEqual(pay.sender.wallets, [P]);
  const d = normalizeFlow({ id: 'wp10b-railway-D-E-1', kind: 'request', txs: ['s3'], sender: { person: 'D', wallets: [bench], txs: [] }, receiver: { person: 'E', wallets: [] } }, { bench });
  assert.equal(d.sender.person, 'A');
  const redeem = normalizeFlow({ id: 'wp10d-redeem-C', kind: 'claim-redeem', txs: ['s4'], sender: { person: 'R1', wallets: [addr('R1')], txs: [] }, receiver: { person: 'C', wallets: [addr('C')] }, given: [addr('C')] }, { bench });
  assert.equal(redeem.origin.person, 'R1'); assert.equal(redeem.sender.person, 'C'); assert.equal(redeem.sender.claimKey, addr('C'));
  assert.equal(normalizeFlow({ id: 'x', kind: 'request', txs: [], sender: { person: 'S78', wallets: [] }, receiver: { person: 'y' } }, { bench }), null);
  const pre = normalizeFlow({ id: 'wp10d-pay-P-R1', kind: 'request', txs: ['s5'], sender: { person: 'P', wallets: [P], txs: [] }, receiver: { person: 'R1', wallets: [] } }, { bench, prefixes: { 'wp10d-': 'd-' } });
  assert.equal(pre.sender.person, 'd-P'); assert.equal(pre.receiver.person, 'd-R1');
});

test('point 56, network viewpoint: the attacker names the submitter IP from a nullifier sent before landing, a follower IP from a rare later request, and an IP wallet; the scorer counts a one-party join and a sender-wallet trace as links', async () => {
  const { attackNet, groupFlows } = await import('./net/netview.mjs');
  const { scoreNet } = await import('./net/netscore.mjs');
  const nf = 'ab'.repeat(32); const W = addr('payerwallet');
  const tx = (sig, time, keys, data) => ({ sig, time, feePayer: R, keys: [R, ...keys], ixs: [{ data: Buffer.from(data, 'hex') }] });
  const flows = groupFlows([tx('s-res', 1000, [addr('pda')], `00${nf}00`), tx('s-pool', 1010, [addr('pda'), addr('pool')], '01'), tx('s-other', 1500, [addr('pool')], '02'), tx('s-other2', 1600, [addr('pool')], '03')]);
  assert.equal(flows.find((f) => f.sigs.includes('s-res')).sigs.length, 2);
  const base = [];
  for (const ip of ['ip-a', 'ip-b', 'ip-c']) for (let t = 0; t < 2000; t += 100) base.push({ t: t * 1000, party: 'vercel', ip, what: 'GET /api/v2/mirror?epoch', ids: [] });
  for (const follow of [false, true]) for (const wallet of [false, true]) {
    const rows = [...base, { t: 990_000, party: 'vercel', ip: 'ip-a', what: 'POST /api/v2/relay', ids: [nf] }];
    if (follow) rows.push({ t: 1_100_000, party: 'vercel', ip: 'ip-b', what: 'getTransaction', ids: ['s-pool'] });
    if (wallet) rows.push({ t: 500_000, party: 'vercel', ip: 'ip-a', what: 'getBalance', ids: [W] });
    const res = attackNet({ rows, flows, wallets: new Set([W]) });
    const r = res.find((x) => x.party === 'vercel' && x.flow?.includes('s-pool'));
    assert.deepEqual(r.submitterIps.map((x) => x.ip), ['ip-a']);
    assert.deepEqual(r.followerIps.map((x) => x.ip), follow ? ['ip-b'] : []);
    const truth = { ipToActor: { 'ip-a': 'P', 'ip-b': 'R', 'ip-c': 'Z' }, actors: { P: { wallets: [W] }, R: { wallets: [] }, Z: { wallets: [] } }, payments: [{ id: 'p1', kind: 'request', payer: 'P', payee: 'R', ids: ['s-pool'] }] };
    const s = scoreNet(res, truth).find((x) => x.party === 'vercel');
    assert.equal(s.submitterNamed, true);
    assert.equal(s.link, follow || wallet, JSON.stringify(s));
    assert.equal(s.senderWalletTrace, wallet);
  }
});

test('WP10e exit shift (point 66): the payer, knowing the paid amount and time, keeps the exits of the a3 window and amount range and ranks them by closeness to the paid amount less the fee', async () => {
  const { huntExit } = await import('./exithunt.mjs');
  const A = 40_000_000; const t0 = 10_000;
  const exits = [
    { wallet: 'early', time: t0 + 100, lamports: A - 650_000 }, // before the 5-minute floor
    { wallet: 'late', time: t0 + 8200, lamports: A - 650_000 }, // after 2 h + 15 min
    { wallet: 'big', time: t0 + 1000, lamports: 3 * A }, // above 2A
    { wallet: 'x1', time: t0 + 2000, lamports: 20_000_000 },
    { wallet: 'x2', time: t0 + 3000, lamports: 39_300_000 },
  ];
  const r = huntExit({ amount: A, fee: 650_000, t0, exits });
  assert.deepEqual(r.set.sort(), ['x1', 'x2']);
  assert.deepEqual(r.ranked, ['x2', 'x1']);
  const wide = huntExit({ amount: A, fee: 650_000, t0, exits, windowS: 7 * 3600, floorS: 0 });
  assert.ok(wide.set.includes('early') && wide.set.includes('late') && !wide.set.includes('big'));
});

test('point 45 in pass 2: a party paid by ANOTHER relayed pool transaction through the same reused operator buffer is no link (the buffer is shared by every relayed flow); a direct transfer into the buffer still is', async () => {
  const DEEP = { ...CFG, infra: [R], ours: [R], walkDepth: 8 };
  for (const transfer of [false, true]) {
    const c = chain(); const owners = crowd(c); const B = addr('opbuf'); const X = addr('w3exit'); owners[X] = 'W3';
    for (let i = 0; i < 3; i++) c.poolTx(R, T - 5000 + i * 10, null, B);
    const sig = c.poolTx(R, T, null, B);
    c.poolTx(R, T + 3000, X, B); // a later exit of W3 through the same buffer
    if (transfer) c.transfer(X, B, 1e6, T + 4000); // the exit wallet itself pays the buffer: outside any relayed flow
    const r = await attack({ viewpoint: 'observer', held: { case: 'op2', txs: [sig], self: [] }, source: localSource(c.records), cfg: DEEP });
    const after = score([r], { owners, cases: { op2: { sender: 'W1', receiver: 'W3' } } }).find((s) => s.side === 'after');
    assert.equal(after.structuralLink, transfer, JSON.stringify(after));
  }
});

test('points 53 and 55: claims are compared with immediate payments in the receiver view; a small-crowd match is a link only where the guard should have acted', async () => {
  const { claimsMoreMatchable, guardOverlay } = await import('./pass2summary.mjs');
  const row = (c, rank, U, combined) => ({ case: c, viewpoint: 'receiver', side: 'before', control: null, rank, universe: U, combined, cls: rank <= 3 && combined <= 3 ? 'top3' : 'not separable' });
  const rows = [row('wp10-f1-request', 10, 100, 20), row('wp10d-pay-P-R1', 20, 100, 20), row('wp10-f1-claim', 30, 100, 30), row('wp10e-redeem-H', 40, 100, 30), row('wp10-4m-1', 1, 50, 1), row('wp10d-pay-P-R2', 1, 50, 2)];
  assert.equal(claimsMoreMatchable(rows).claimsMoreMatchable, false);
  assert.equal(claimsMoreMatchable([...rows.slice(0, 2), row('wp10-f1-claim', 2, 100, 3), row('wp10e-redeem-H', 3, 100, 2)]).claimsMoreMatchable, true);
  const g = guardOverlay(rows, [{ match: '^wp10-4m-', shouldHaveActed: true }, { match: '^wp10d-pay-', shouldHaveActed: false }]);
  assert.deepEqual(g.map((x) => [x.case, x.link]), [['wp10-4m-1', true], ['wp10d-pay-P-R2', false]]);
});
