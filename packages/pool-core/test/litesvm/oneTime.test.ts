/**
 * Option d on the real programs (wallet-2026-11-04): a deposit made by a one-time key the 24 words derive, funded by a
 * plain transfer that pays the Solana Pay request the screen shows, as a wallet app or an exchange would. The real
 * zk_shielded and verifier v2 .so files run on litesvm, with the runtime's own fee and rent rules: the key must end at
 * exactly 0 (a key left between 0 and the rent-exempt minimum would make the deposit fail). An excess goes back to its
 * sender in the deposit transaction. Then a payment from that balance, and the adversarial receiver on exactly what
 * the payee synced, with one hop more than the other suites: each deposit replaced by whoever funded its key.
 * merge-2026-11-08 repair (review): two keys one wallet funded, and a payment their doors make together, the case
 * where that one hop does find the wallet: the payer's plan carries the notice. The shim now answers jsonParsed for
 * system transfers (shim.ts parsedIx), so the mirror's windows carry each key's first funder here too (fix 6).
 * Lane program 2026-12-01: the mirror reads a key's funder strictly before its deposit's slot (rpcSource.ts
 * firstFunder, 886ea7b9), as on a cluster, where the funding is seen at 'confirmed' only once its block is closed and
 * the deposit then lands in a later one. The litesvm clock moves only when a test warps it, so a funding and its
 * deposit shared one slot here and the mirror found no funder: the paying screen now closes the funding's slot before
 * the source reads the key (oneTimeConnection).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Keypair, PublicKey, SystemProgram, type Connection } from '@solana/web3.js';
import { oneTimeDepositSource, type FundingProgress, type FundingRequest, type FundingView } from '../../src/chain/oneTimeSigner.js';
import { oneTimeFunding } from '../../src/oneTimeDeposit.js';
import { depositKeySeed } from '../../src/keys.js';
import { ZK_SHIELDED } from '../../src/chain/ix.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { attackReceiverView, type ViewDeposit } from '../../src/adversary.js';
import { sumMatches } from '../../src/guard.js';
import { depositFunder } from '../../src/sync.js';
import { ERA, startWorld, type World } from './world.js';
import { fund, makeWallet } from './wallets.js';

let W: World;
const log = (s: string) => console.log(`[litesvm one-time] ${s}`);
const blind = () => randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b));

beforeAll(async () => { W = await startWorld(); }, 120_000);
afterAll(async () => { await W?.close(); });

/** the address and lamports of a Solana Pay transfer request, read back exactly from its SOL text */
function readRequest(url: string): { to: string; lamports: bigint } {
  const m = /^solana:([1-9A-HJ-NP-Za-km-z]{32,44})\?amount=(\d+)(?:\.(\d{1,9}))?$/.exec(url);
  if (!m) throw new Error(`not a plain transfer request: ${url}`);
  return { to: m[1], lamports: BigInt(m[2]) * 1_000_000_000n + BigInt((m[3] ?? '').padEnd(9, '0')) };
}

const balance = async (a: string | PublicKey) => BigInt(await W.conn.getBalance(new PublicKey(a), 'confirmed'));

/** who sent to `address`, as anyone reads it from the chain: the fee payers of the transactions naming it, newest first */
const sendersOf = async (address: string) => [...new Set(W.shim.landed.filter((l) => l.ok && l.keys.includes(address) && l.keys[0] !== address).map((l) => l.keys[0]).reverse())];

/** the screen with a wallet app that pays the request it shows: `pay(progress, n)` says how much the n-th payment sends */
function payingScreen(from: Keypair, pay: (p: FundingProgress, n: number) => bigint | null) {
  const seen = { req: null as FundingRequest | null, updates: [] as FundingProgress[], paid: [] as bigint[], closed: 0, errors: [] as unknown[] };
  let paidAtHeld: bigint | null = null;
  let busy = false;
  // the payment in flight: it lands, then its slot closes (the clock moves one slot) before the key is read again
  let inflight: Promise<unknown> = Promise.resolve();
  return {
    seen,
    settled: () => inflight,
    show(req: FundingRequest): FundingView {
      seen.req = req;
      return {
        update(p) {
          seen.updates.push(p);
          // once per balance seen (a read answered late shows an old balance again: never pay twice for it)
          if (!p.url || busy || paidAtHeld === p.held) return;
          const ask = readRequest(p.url);
          if (ask.to !== req.address || ask.lamports !== p.ask) seen.errors.push(new Error(`request ${p.url} is not the ask ${p.ask}`));
          const amount = pay(p, seen.paid.length);
          if (amount === null) return;
          paidAtHeld = p.held;
          seen.paid.push(amount);
          busy = true;
          inflight = W.sendWire([SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: new PublicKey(ask.to), lamports: amount })], [from])
            .then(() => W.warp(1))
            .catch((e: unknown) => seen.errors.push(e))
            .finally(() => { busy = false; });
        },
        stopped: new Promise<void>(() => {}),
        close() { seen.closed++; },
      };
    },
  };
}

/**
 * The connection a one-time source reads through, as on a cluster: a key's balance is read only after the screen's
 * payment in flight has landed and its slot has closed, so the deposit the source then sends lands in a later slot
 * than its funding (the mirror's funder read needs that, rpcSource.ts firstFunder).
 */
function oneTimeConnection(screen: { settled: () => Promise<unknown> }): Connection {
  return new Proxy(W.conn, {
    get(target, k) {
      if (k === 'getBalance') return async (...a: Parameters<Connection['getBalance']>) => { await screen.settled(); return target.getBalance(...a); };
      const v = Reflect.get(target, k, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

const cuOf = (logs: string[]) => logs.map((l) => new RegExp(`^Program ${ZK_SHIELDED.toBase58()} consumed (\\d+) of`).exec(l)).find(Boolean)?.[1];

describe('one-time deposit keys on the real programs (litesvm)', () => {
  it('short then the rest, and over with the extra sent back: each key deposits once and ends at 0; a payment from that balance; the receiver finds neither the key nor its funder', async () => {
    const msA = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff);
    const A = makeWallet(W); const B = makeWallet(W);
    await A.create({ ms: msA }); await B.create();
    const P = await fund(W, 3_000_000_000); // A's public wallet (or exchange) that pays the request
    const Q = await fund(W, 2_000_000_000); // B's

    // A: 1 SOL door; the wallet app first sends a part, then the rest the screen asks for
    const doorA = 1_000_000_000n;
    const needA = oneTimeFunding(doorA);
    const sa = payingScreen(P, (p, n) => (n === 0 ? 200_000_000n : p.ask));
    const sigA = await A.deposit(doorA, oneTimeDepositSource({ connection: oneTimeConnection(sa), era: ERA, show: sa.show, funders: sendersOf, pollMs: 20 }));
    expect(sa.seen.errors).toEqual([]);
    const keyA = sa.seen.req!.address;
    // key 0 of A's words, never one of A's other keys
    expect(keyA).toBe(Keypair.fromSeed(depositKeySeed(msA, 0n)).publicKey.toBase58());
    expect(sa.seen.req).toMatchObject({ need: needA, door: doorA, index: 0n });
    expect(sa.seen.paid).toEqual([200_000_000n, needA - 200_000_000n]);
    expect(sa.seen.updates.some((u) => u.state.kind === 'short' && u.ask === needA - 200_000_000n)).toBe(true);
    expect(sa.seen.closed).toBe(1);
    // the runtime charged exactly what oneTimeFunding counts: the key is at 0
    expect(await balance(keyA)).toBe(0n);
    const depA = W.shim.landed.find((l) => l.sig === sigA)!;
    expect(depA.ok).toBe(true);
    expect(depA.keys[0]).toBe(keyA);
    expect(depA.fee).toBe(5_000); // one signature: the key's
    expect(depA.keys).not.toContain(P.publicKey.toBase58());
    log(`exact deposit: ${cuOf(depA.logs)} CU in zk_shielded`);
    const eA = A.vault().all().find((e) => e.type === 'deposit')!;
    expect(eA.data).toMatchObject({ address: keyA, otk: '0', funders: P.publicKey.toBase58(), fundersUnknown: '' });

    // B: 0.5 SOL door; the exchange sends 0.123456789 SOL more than asked, which goes back in the deposit transaction
    const doorB = 500_000_000n;
    const needB = oneTimeFunding(doorB);
    const extra = 123_456_789n;
    const qBefore = await balance(Q.publicKey);
    const sb = payingScreen(Q, (p) => p.ask + extra);
    const sigB = await B.deposit(doorB, oneTimeDepositSource({ connection: oneTimeConnection(sb), era: ERA, show: sb.show, funders: sendersOf, pollMs: 20 }));
    expect(sb.seen.errors).toEqual([]);
    const keyB = sb.seen.req!.address;
    expect(await balance(keyB)).toBe(0n);
    // Q paid what the deposit spends and its own transfer's fee, nothing more
    expect(await balance(Q.publicKey)).toBe(qBefore - needB - 5_000n);
    const depB = W.shim.landed.find((l) => l.sig === sigB)!;
    expect(depB.ok).toBe(true);
    expect(depB.keys[0]).toBe(keyB);
    expect(depB.keys).toContain(Q.publicKey.toBase58());
    log(`over-funded deposit with its refund: ${cuOf(depB.logs)} CU in zk_shielded, ${depB.fee} lamports fee`);

    // the crowd deposits after A and B, a few seconds apart
    for (let i = 0; i < 25; i++) { await W.warp(8); await W.depositAs(await fund(W, 1_000_000_000), 500_000_000n, blind()); }
    await W.crank();
    await W.checkpoint(); await W.checkpoint(); await W.checkpoint();
    await A.sync(); await B.sync();
    expect(A.balance().v2.ready).toBe(doorA);
    expect(B.balance().v2.ready).toBe(doorB);
    expect(A.pendingOneTime()).toEqual([]);

    // A pays B's request from the balance the one-time key funded
    const amount = 370_000_000n;
    const req = await B.createRequest({ amountLamports: amount });
    const plan = A.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: amount });
    expect(plan.route.route).toBe('v2');
    expect(plan.guard.verdict).toBe('send');
    const before = W.shim.landed.length;
    const res = await A.send(await A.prepare(plan), { waitLandingMs: 120_000 });
    expect(res.attempts).toBe(1);
    const flow = W.shim.landed.slice(before);
    expect(flow.every((l) => l.ok)).toBe(true);
    // nothing of the payment names A's key or its funder
    for (const l of flow) {
      expect(l.keys).not.toContain(keyA);
      expect(l.keys).not.toContain(P.publicKey.toBase58());
    }
    await W.crank(); await W.checkpoint();
    await A.sync(); await B.sync();
    expect(B.balance().v2.lamports).toBe(doorB + amount);

    // the adversarial receiver on exactly what B synced: every deposit's key, and one hop back, the key's funders
    const evs = B.replica.events;
    const deps: ViewDeposit[] = evs.filter((e) => e.kind === 'deposit').map((e) => (e.kind === 'deposit' ? { address: new PublicKey(e.meta.feePayer).toBase58(), door: e.log.door, time: e.meta.unixTs, g: e.log.tree } : null!));
    expect(deps.map((d) => d.address)).toContain(keyA);
    const hop: ViewDeposit[] = [];
    for (const d of deps) {
      const s = await sendersOf(d.address);
      for (const a of s.length ? s : [d.address]) hop.push({ ...d, address: a });
    }
    expect(hop.map((d) => d.address)).toContain(P.publicKey.toBase58());
    const vjs = evs.filter((e) => e.kind === 'vjs');
    const last = vjs[vjs.length - 1];
    if (!last || last.kind !== 'vjs') throw new Error('no payment synced');
    for (const [view, who] of [[deps, keyA], [hop, P.publicKey.toBase58()]] as const) {
      for (const a of [amount, amount + plan.fee]) {
        const sets = attackReceiverView({ amount: a, landingTime: last.meta.unixTs, g: 0, kind: 'internal', poolDeposits: view, params: B.poolParams() });
        expect(sets.length).toBeGreaterThan(0);
        const links = sets.filter((s) => s.addresses.length < 20 && s.addresses.includes(who));
        expect(links, JSON.stringify(links.map((l) => l.attacker))).toEqual([]);
      }
    }
    // B's own records hold neither A's key nor A's funder
    const held = JSON.stringify(B.vault().all(), (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    expect(held.includes(keyA)).toBe(false);
    expect(held.includes(P.publicKey.toBase58())).toBe(false);
  }, 1_800_000);

  it('two keys one wallet funded, a payment their doors make together: one hop back the receiver would find that wallet, and the plan of the payer says so', async () => {
    const C = makeWallet(W);
    await C.create();
    const P = await fund(W, 3_000_000_000);
    const P58 = P.publicKey.toBase58();
    const door = 500_000_000n;
    const keys: string[] = [];
    for (let i = 0; i < 2; i++) {
      // D17: an hour apart, like the deposits of one wallet (9,003 slots of 400 ms: 3,601 s)
      if (i) await W.warp(9_003);
      const s = payingScreen(P, (p) => p.ask);
      await C.deposit(door, oneTimeDepositSource({ connection: oneTimeConnection(s), era: ERA, show: s.show, funders: sendersOf, pollMs: 20 }));
      expect(s.seen.errors).toEqual([]);
      const key = s.seen.req!.address;
      // as on a cluster: the key's funding landed in an earlier slot than its deposit
      const named = W.shim.landed.filter((l) => l.ok && l.keys.includes(key));
      expect(named.find((l) => l.keys[0] !== key)!.slot).toBeLessThan(named.find((l) => l.keys[0] === key)!.slot);
      keys.push(key);
    }
    expect(new Set(keys).size).toBe(2);
    // the wallet read each key's funder after its funding: P for both
    expect(C.vault().all().filter((e) => e.type === 'deposit').map((e) => e.data.funders)).toEqual([P58, P58]);
    // 25 wallets of 0.5 SOL (their pairs make the sum, by key), then 25 of 2 SOL (the crowd and the timing)
    for (let i = 0; i < 25; i++) { await W.warp(8); await W.depositAs(await fund(W, 1_000_000_000), door, blind()); }
    for (let i = 0; i < 25; i++) { await W.warp(8); await W.depositAs(await fund(W, 3_000_000_000), 2_000_000_000n, blind()); }
    await W.crank();
    await W.checkpoint(); await W.checkpoint(); await W.checkpoint();
    await C.sync();
    expect(C.balance().v2.ready).toBe(2n * door);
    // fix 6 on the real programs: the windows C synced carry P as the first funder of both keys
    const firsts = C.replica.events.flatMap((e) => (e.kind === 'deposit' && keys.includes(new PublicKey(e.meta.feePayer).toBase58()) ? [depositFunder(e.meta)] : []));
    expect(firsts.map((f) => (f ? new PublicKey(f).toBase58() : null))).toEqual([P58, P58]);
    const amount = 800_000_000n;
    const params = C.poolParams();
    // not vacuous: the two doors pay R(a + F) together
    expect(sumMatches(2n * door, amount, params)).toBe(true);
    const plan = C.planPayment({ to: { kind: 'claim' }, amountLamports: amount });
    // what a receiver reads: every deposit's key, and one hop back the key's funders, at the landing the guard assumed
    const deps: ViewDeposit[] = C.replica.events.filter((e) => e.kind === 'deposit').map((e) => (e.kind === 'deposit' ? { address: new PublicKey(e.meta.feePayer).toBase58(), door: e.log.door, time: e.meta.unixTs, g: e.log.tree } : null!));
    for (const k of keys) expect(deps.map((d) => d.address)).toContain(k);
    const hop: ViewDeposit[] = [];
    for (const d of deps) {
      const s = await sendersOf(d.address);
      for (const a of s.length ? s : [d.address]) hop.push({ ...d, address: a });
    }
    const T = W.unix + 5;
    const linked = (view: ViewDeposit[], who: string[]) => [amount, amount + params.F].some((a) =>
      attackReceiverView({ amount: a, landingTime: T, g: 0, kind: 'internal', poolDeposits: view, params })
        .some((s) => s.addresses.length < 20 && who.some((k) => s.addresses.includes(k))));
    expect(linked(hop, [P58])).toBe(true);
    // a link exists one hop back, so the payer is told (Point 82: a send to others never waits, the hold is the notice)
    expect(plan.guard).toMatchObject({ verdict: 'send', notice: true });
    expect(plan.guard.reasons.find((r) => r.code === 'top-up-sum')).toMatchObject({ blocking: true, crowd: 1 });
    expect(linked(deps, keys)).toBe(false);
    log(`two keys funded by one wallet: notice ${plan.guard.notice}, reasons ${plan.guard.reasons.map((r) => `${r.code}:${r.crowd}${r.blocking ? '(blocking)' : ''}`).join(', ')}`);
  }, 1_800_000);
});
