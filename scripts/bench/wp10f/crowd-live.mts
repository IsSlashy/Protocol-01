/**
 * Test tooling (not product code). WP10f item 5 (founder points 75 to 77): a test crowd that looks real, and the pass-3 flows among it, on devnet,
 * through the relayer worker over HTTP (packages/pool-core/src/server/main.ts, started apart, PoW on), with the fixed
 * client (pool-core of this tree). Devnet only; key files by path, never printed; the RPC key stays in the
 * environment; link texts stay in --dir.
 *
 *   crowd-live.mts --dir <run dir> --truth <ground truth dir> --keys <keys dir> [--base http://127.0.0.1:8790]
 *                  [--rpc-env HELIUS_API_KEY] [--fillers 115] [--speed 1]
 *
 * Funding: hop wallets airdropped by the Helius devnet faucet (requestAirdrop, the shared devnet faucet key), then
 * each actor funded by a random hop 5 to 45 minutes before its deposit (never seconds before). No key of ours funds
 * anyone; nothing is swept back. Fillers deposit one door each at spread times; the early ones then pay each other,
 * send links (redeemed by others) and withdraw to fresh wallets at random times, through the guard like anyone.
 * Pass-3 flows: P1, P2, P3 pay R1, R2, R3 by request (guarded immediate payments), P4 sends a bearer link that HD
 * redeems, R1, R2, R3 withdraw at once to fresh X1, X2, X3 (shifted, guarded exits). Every action is journaled
 * (restart-safe) and written to the ground truth with its funding path.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomInt } from 'node:crypto';
import { join } from 'node:path';
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from '@solana/web3.js';
import { args, rpcUrl, send, DEVNET_GENESIS } from '../wp10/common.mts';
import { big, depositSigner, findVjs, Journal, loadKeyFile, openWallet, pub, saveKey, transport, type Wal } from './crowd-lib.mts';

const a = args();
const dir = a.dir; const truth = a.truth; const keys = a.keys;
if (!dir || !truth || !keys) throw new Error('--dir, --truth and --keys are required');
for (const d of [dir, truth, keys]) mkdirSync(d, { recursive: true });
const base = a.base ?? 'http://127.0.0.1:8790';
const speed = Number(a.speed ?? 1);
const conn = new Connection(rpcUrl(a['rpc-env']), { commitment: 'confirmed' });
if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error('not devnet: refusing');
const f = transport(base, join(dir, 'mirror-cache'));
const J = new Journal(join(dir, 'journal.jsonl'));
const T = (file: string, rec: Record<string, unknown>) => appendFileSync(join(truth, file), JSON.stringify({ at: new Date().toISOString(), ...rec }, big) + '\n');
const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const U = (lo: number, hi: number) => lo + randomInt(0, 1_000_000) / 1_000_000 * (hi - lo);
const MIN = 60;

/* ---------------- the plan (drawn once, kept in --dir) ---------------- */

interface Actor { name: string; role: 'filler' | 'payer'; door: string; depositAt: number; hop: string; fundAt: number; spend?: { kind: 'pay' | 'link' | 'exit'; at: number; amount: string; to?: string; redeemDelay?: number }; exit2?: { at: number; amount: string } }
interface Plan { start: number; hops: { name: string; airdropAt: number; lamports: string }[]; actors: Actor[]; payments: { payer: string; to: string; kind: 'request' | 'link'; amount: string }[]; redeemDelay: number }

function makePlan(): Plan {
  const nF = Number(a.fillers ?? 115);
  const hops = Array.from({ length: 5 }, (_, i) => ({ name: `H${i + 1}`, airdropAt: i * 2 * MIN, lamports: String(LAMPORTS_PER_SOL / 2) }));
  const doors = () => { const x = randomInt(0, 100); return x < 40 ? 5_000_000n : x < 85 ? 10_000_000n : 20_000_000n; };
  const actors: Actor[] = [];
  let t = 15 * MIN;
  const payerAt = new Set([30, 34, 38, 42]);
  let p = 0;
  for (let i = 0; actors.filter((x) => x.role === 'filler').length < nF; i++) {
    const isPayer = payerAt.has(i);
    const name = isPayer ? `P${++p}` : `F${String(actors.filter((x) => x.role === 'filler').length + 1).padStart(3, '0')}`;
    const hop = hops[randomInt(0, hops.length)];
    const fundAt = Math.max(hop.airdropAt + 3 * MIN, t - U(5 * MIN, 45 * MIN));
    actors.push({ name, role: isPayer ? 'payer' : 'filler', door: String(isPayer ? 10_000_000n : doors()), depositAt: Math.round(t), hop: hop.name, fundAt: Math.round(fundAt) });
    t += U(20, 100);
  }
  // the early fillers spend at random times after their maturity: pay another filler, send a link, or withdraw
  const fillers = actors.filter((x) => x.role === 'filler');
  const early = fillers.slice(0, 60);
  for (const x of early) {
    const r = randomInt(0, 100);
    const kind = r < 40 ? 'pay' : r < 60 ? 'link' : 'exit';
    // a private payment is at least V_min (0.00225 SOL)
    const amount = kind === 'exit' ? 2_000_000n + BigInt(randomInt(0, 21)) * 100_000n : 2_500_000n + BigInt(randomInt(0, 16)) * 100_000n;
    const to = kind === 'exit' ? undefined : fillers[60 + randomInt(0, fillers.length - 60)].name;
    x.spend = { kind, at: Math.round(x.depositAt + 6 * MIN - Math.log(1 - U(0, 0.999)) * 40 * MIN), amount: String(amount), to, redeemDelay: Math.round(U(10 * MIN, 60 * MIN)) };
  }
  // a second wave of exits by early fillers who received nothing, spread over the hours the payees exit in
  const received = new Set(early.map((x) => x.spend?.to).filter(Boolean));
  const lastDeposit = actors[actors.length - 1].depositAt;
  for (const x of early.filter((y) => !received.has(y.name) && BigInt(y.door) >= 10_000_000n).slice(0, 30)) {
    x.exit2 = { at: Math.round(lastDeposit - 40 * MIN + U(0, 120 * MIN)), amount: String(1_700_000n + BigInt(randomInt(0, 15)) * 100_000n) };
  }
  const payments = [
    { payer: 'P1', to: 'R1', kind: 'request' as const, amount: '3000000' },
    { payer: 'P2', to: 'R2', kind: 'request' as const, amount: '4000000' },
    { payer: 'P3', to: 'R3', kind: 'request' as const, amount: '3500000' },
    { payer: 'P4', to: 'HD', kind: 'link' as const, amount: '3000000' },
  ];
  return { start: 0, hops, actors, payments, redeemDelay: Math.round(U(10 * MIN, 40 * MIN)) };
}
const planPath = join(dir, 'plan.json');
const plan: Plan = existsSync(planPath) ? JSON.parse(readFileSync(planPath, 'utf8')) : makePlan();
if (!existsSync(planPath)) writeFileSync(planPath, JSON.stringify(plan, null, 1));
const at = (s: number) => (plan.start + s / speed) * 1000;
const savePlan = () => writeFileSync(planPath, JSON.stringify(plan, null, 1));
const due = (s: number) => Date.now() >= at(s);

/* ---------------- keys, wallets, locks ---------------- */

function keyOf(name: string): Keypair {
  const p = join(keys, `${name}.json`);
  if (!existsSync(p)) saveKey(p, Keypair.generate());
  return loadKeyFile(p);
}
const wallets = new Map<string, Promise<Wal>>();
const wal = (name: string) => { if (!wallets.has(name)) wallets.set(name, openWallet(name, join(dir, 'vaults'), conn, f, base)); return wallets.get(name)!; };
mkdirSync(join(dir, 'vaults'), { recursive: true });
const locks = new Map<string, Promise<unknown>>();
function locked<R>(name: string, fn: () => Promise<R>): Promise<R> {
  const prev = locks.get(name) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(name, next.catch(() => {}));
  return next;
}
const actorsInfo: Record<string, string> = {};
for (const x of plan.actors) actorsInfo[x.name] = pub(keyOf(x.name));
for (const h of plan.hops) actorsInfo[h.name] = pub(keyOf(h.name));
writeFileSync(join(truth, 'actors.json'), JSON.stringify({ addresses: actorsInfo, roles: Object.fromEntries(plan.actors.map((x) => [x.name, x.role])) }, null, 1));

/* ---------------- actions ---------------- */

/**
 * The faucet first (3 tries, 5 minutes apart); when it keeps refusing and --fallback-funder is given, the hop is funded
 * from that key of ours through one fresh intermediate wallet, 5 to 20 minutes apart (labelled as ours in the truth).
 */
async function airdrop(h: Plan['hops'][number]) {
  const k = keyOf(h.name);
  const tries = a['fallback-funder'] ? 2 : 24;
  for (let i = 0; i < tries; i++) {
    try {
      const sig = await conn.requestAirdrop(k.publicKey, Number(h.lamports));
      const life = await conn.getLatestBlockhash('confirmed');
      await conn.confirmTransaction({ signature: sig, ...life }, 'confirmed');
      const tx = await conn.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
      const from = tx?.transaction.message.staticAccountKeys[0]?.toBase58();
      J.put(`airdrop:${h.name}`, { sig });
      T('funding.jsonl', { kind: 'faucet-airdrop', label: 'Helius devnet requestAirdrop (shared devnet faucet)', from, to: pub(k), toActor: h.name, lamports: h.lamports, sig });
      log(`airdrop ${h.name} ok`);
      return;
    } catch (e) { log(`airdrop ${h.name} failed (${String(e).slice(0, 80)}), retry`); if (i + 1 < tries) await sleep((a['fallback-funder'] ? 2 : 5) * 60_000); }
  }
  if (!a['fallback-funder']) throw new Error(`airdrop ${h.name}: the faucet refused for 2 h`);
  const ours = loadKeyFile(a['fallback-funder']);
  const mid = keyOf(`${h.name}-via`);
  const lam = Number(h.lamports);
  if (!J.has(`via1:${h.name}`)) {
    const s1 = await send(conn, [SystemProgram.transfer({ fromPubkey: ours.publicKey, toPubkey: mid.publicKey, lamports: lam + 20_000 })], [ours], `via ${h.name}`);
    J.put(`via1:${h.name}`, { sig: s1.sig });
    T('funding.jsonl', { kind: 'ours-via-hop', label: `our bench key to a fresh intermediate wallet (the faucet refused): test setup, ours`, from: pub(ours), fromActor: 'bench (ours)', to: pub(mid), toActor: `${h.name}-via`, lamports: lam + 20_000, sig: s1.sig });
    await sleep(Math.round(U(5 * MIN, 20 * MIN)) * 1000);
  }
  // the intermediate wallet is emptied (a remainder under the rent minimum is refused)
  const all = (await conn.getBalance(mid.publicKey, 'confirmed')) - 5_000;
  const s2 = await send(conn, [SystemProgram.transfer({ fromPubkey: mid.publicKey, toPubkey: k.publicKey, lamports: all })], [mid], `hop ${h.name}`);
  J.put(`airdrop:${h.name}`, { sig: s2.sig, via: true });
  T('funding.jsonl', { kind: 'ours-via-hop', label: `intermediate wallet to hop ${h.name}: test setup, ours (two hops from the bench key)`, from: pub(mid), fromActor: `${h.name}-via`, to: pub(k), toActor: h.name, lamports: all, sig: s2.sig });
  log(`hop ${h.name} funded through ${h.name}-via (faucet refused)`);
}

async function fund(x: Actor) {
  const lamports = Number(BigInt(x.door) + 1_000_000n);
  // the planned hop, or another one when it is short (the hop actually used is the one in the truth)
  let hopName = x.hop;
  let hop = keyOf(hopName);
  if ((await conn.getBalance(hop.publicKey, 'confirmed')) < lamports + 10_000) {
    let found = false;
    for (const h of plan.hops) { const k = keyOf(h.name); if ((await conn.getBalance(k.publicKey, 'confirmed')) >= lamports + 10_000) { hopName = h.name; hop = k; found = true; break; } }
    if (!found) throw new Error(`no hop can fund ${x.name}: devnet SOL ran out`);
  }
  const s = await send(conn, [SystemProgram.transfer({ fromPubkey: hop.publicKey, toPubkey: keyOf(x.name).publicKey, lamports })], [hop], `fund ${x.name}`);
  J.put(`fund:${x.name}`, { sig: s.sig });
  T('funding.jsonl', { kind: 'hop', label: `hop ${hopName} (fresh) to ${x.role} ${x.name}`, from: pub(hop), fromActor: hopName, to: pub(keyOf(x.name)), toActor: x.name, lamports, sig: s.sig });
}

async function deposit(x: Actor) {
  const k = keyOf(x.name);
  const w = await wal(x.name);
  let sig = '';
  await locked(x.name, () => w.deposit(BigInt(x.door), depositSigner(conn, k, (s) => { sig = s; })));
  J.put(`dep:${x.name}`, { sig });
  T('deposits.jsonl', { actor: x.name, role: x.role, address: pub(k), door: x.door, sig });
  log(`deposit ${x.name} ${x.door}`);
}

/** pay through the guard: re-plan every 90 s while it holds (the scheduled release), then send and record */
async function payReleased(from: string, to: () => Promise<{ kind: 'request'; text: string } | { kind: 'claim' }>, amount: bigint, key: string, extra: Record<string, unknown>) {
  if (J.has(`sending:${key}`)) { log(`${key}: was being sent at a restart; left as uncertain`); T('flows.jsonl', { id: key, uncertain: true, ...extra }); return null; }
  const w = await wal(from);
  const payee = await to();
  const t0 = Date.now();
  let firstHold: Record<string, unknown> | null = null;
  let last: Record<string, unknown> | null = null;
  for (;;) {
    const r = await locked(from, async () => {
      await w.sync();
      let plan;
      try { plan = w.planPayment({ to: payee, amountLamports: amount }); } catch (e) {
        const code = (e as { code?: string }).code ?? '';
        if (code === 'insufficient' || code === 'hold' || code === 'no-checkpoint') return { wait: true, g: { verdict: 'not-ready', reason: code, at: new Date().toISOString() } as Record<string, unknown> };
        throw e;
      }
      const g: Record<string, unknown> = { verdict: plan.guard.verdict, crowd: plan.guard.crowd, threshold: plan.guard.threshold, waitSeconds: plan.guard.waitSeconds, reasons: plan.guard.reasons.filter((x) => x.blocking).map((x) => `${x.code}:${x.crowd}`), at: new Date().toISOString() };
      if (plan.route.route !== 'v2') return { wait: true, g: { ...g, route: plan.route.route, reason: plan.route.reason } };
      if (plan.guard.verdict === 'hold') return { wait: true, g };
      J.put(`sending:${key}`, {});
      const res = await w.send(await w.prepare(plan), { mode: plan.guard.verdict === 'discreet' ? 'discreet' : 'immediate', waitLandingMs: 300_000 });
      return { wait: false, g, res };
    });
    if (r.wait) {
      if (!firstHold || (Date.now() - t0) % (20 * 60_000) < 90_000) log(`${key} waits: ${JSON.stringify(r.g)}`);
      if (!firstHold) firstHold = r.g; last = r.g; await sleep(90_000); continue;
    }
    const tx = await findVjs(conn, Buffer.from(r.res!.nf1).toString('hex'));
    const rec = { id: key, from, amount, guardAtRelease: r.g, firstHold, lastHold: last, heldSeconds: Math.round((Date.now() - t0) / 1000), slot: r.res!.slot, tx, ...extra };
    J.put(key, { sig: tx?.sig });
    T('flows.jsonl', rec);
    log(`${key} landed ${tx?.sig ?? '?'}`);
    return r.res!;
  }
}

async function redeem(holder: string, linkFile: string, key: string, extra: Record<string, unknown>) {
  const w = await wal(holder);
  const text = readFileSync(linkFile, 'utf8').trim();
  for (let i = 0; i < 40; i++) {
    try {
      const r = await locked(holder, async () => { await w.sync(); return w.claim(text, { waitLandingMs: 300_000 }); });
      const tx = await findVjs(conn, Buffer.from(r.nf1).toString('hex'));
      J.put(key, { sig: tx?.sig });
      T('flows.jsonl', { id: key, kind: 'redemption', holder, slot: r.slot, tx, ...extra });
      log(`${key} landed ${tx?.sig ?? '?'}`);
      return;
    } catch (e) { log(`${key}: ${String(e).slice(0, 100)}; retry in 2 min`); await sleep(120_000); }
  }
}

/**
 * a withdrawal with the wallet's own rules (shifted total, spread start, exit crowd, point 84 time limit), to a fresh
 * wallet the actor treats as its own (connect: point 82 keeps the exit guard for the user's own withdrawal only)
 */
async function exitTo(who: string, amount: bigint, key: string, extra: Record<string, unknown>) {
  const X = Keypair.generate(); // fresh, never funded by us, no key kept (its funds stay there)
  const w = await wal(who);
  w.connect(X.publicKey.toBase58());
  const t0 = Date.now();
  const holds: string[] = [];
  // the received or deposited money must be ready (in a checkpoint) before the wallet can shape the exit
  for (let i = 0; i < 120; i++) {
    const ready = await locked(who, async () => { await w.sync(); return w.balance().v2.ready; });
    if (ready >= amount + 650_000n) break;
    await sleep(60_000);
  }
  const off = w.on((e) => {
    if (e.kind !== 'guardHold') return;
    if (holds.length % 20 === 0) log(`${key} held: crowd ${e.crowd} of ${e.threshold}; ${e.reasons.join('|').slice(0, 160)}`);
    if (holds.length < 400) holds.push(`${new Date().toISOString()} crowd ${e.crowd} of ${e.threshold}: ${e.reasons.join('|')}`);
  });
  try {
    const r = await locked(who, async () => {
      await w.sync();
      return w.exitDiluted({ address: X.publicKey.toBase58(), amountLamports: amount, pollMs: 60_000, waitLandingMs: 300_000, readyWaitMs: 3_600_000, onSchedule: (s) => log(`${key}: first part at ${new Date(s[0] * 1000).toISOString()}`) });
    });
    const parts = [];
    for (const p of r.results) parts.push({ slot: p.slot, tx: await findVjs(conn, Buffer.from(p.nf1).toString('hex')) });
    J.put(key, { to: X.publicKey.toBase58() });
    T('flows.jsonl', { id: key, kind: 'exit', from: who, to: X.publicKey.toBase58(), asked: amount, pieces: r.pieces, kept: r.kept, parts, heldSeconds: Math.round((Date.now() - t0) / 1000), holds: holds.slice(0, 3).concat(holds.length > 3 ? [`... ${holds.length} hold events`] : []), ...extra });
    log(`${key} landed (${parts.length} part)`);
  } finally { off(); }
}

/* ---------------- the scheduler ---------------- */

// phase 0: the faucet funds every hop first, a few minutes apart; then the timeline starts (hop times are relative)
if (!plan.start) {
  await Promise.all(plan.hops.map((h, i) => (J.has(`airdrop:${h.name}`) ? Promise.resolve() : sleep(i * 45_000).then(() => airdrop(h)))));
  plan.start = Math.floor(Date.now() / 1000);
  savePlan();
}
for (const h of plan.hops) h.airdropAt = -3_600;

const running = new Set<string>();
const cooldown = new Map<string, number>();
function launch(key: string, fn: () => Promise<unknown>) {
  if (J.has(key) || running.has(key) || (cooldown.get(key) ?? 0) > Date.now()) return;
  running.add(key);
  fn().catch((e) => {
    cooldown.set(key, Date.now() + 10 * 60_000); log(`${key} FAILED ${String(e).slice(0, 300)}`); T('errors.jsonl', { key, error: String(e).slice(0, 500) }); if (/ran out/.test(String(e))) { log('STOP: devnet SOL ran out'); process.exit(4); } })
    .finally(() => running.delete(key));
}

log(`plan: ${plan.actors.length} actors, start ${new Date(plan.start * 1000).toISOString()}, speed ${speed}`);
for (;;) {
  for (const h of plan.hops) if (due(h.airdropAt)) launch(`airdrop:${h.name}`, () => airdrop(h));
  for (const x of plan.actors) {
    if (due(x.fundAt) && J.has(`airdrop:${x.hop}`)) launch(`fund:${x.name}`, () => fund(x));
    if (due(x.depositAt) && J.has(`fund:${x.name}`)) launch(`dep:${x.name}`, () => deposit(x));
    const s = x.spend;
    if (s && due(s.at) && J.has(`dep:${x.name}`)) {
      if (s.kind === 'exit') launch(`spend:${x.name}`, () => exitTo(x.name, BigInt(s.amount), `spend:${x.name}`, { role: 'filler' }));
      else launch(`spend:${x.name}`, async () => {
        const to = s.kind === 'pay' ? async () => ({ kind: 'request' as const, text: (await (await wal(s.to!)).createRequest({ amountLamports: BigInt(s.amount) })).text }) : async () => ({ kind: 'claim' as const });
        const r = await payReleased(x.name, to, BigInt(s.amount), `spend:${x.name}`, { kind: s.kind === 'pay' ? 'payment' : 'link', payee: s.kind === 'pay' ? s.to : undefined, role: 'filler' });
        if (r?.claimLink) writeFileSync(join(dir, `link-${x.name}.txt`), r.claimLink);
      });
    }
    if (s?.kind === 'link' && J.has(`spend:${x.name}`) && existsSync(join(dir, `link-${x.name}.txt`)) && Date.now() >= Date.parse(String(J.get(`spend:${x.name}`)!.at)) + s.redeemDelay! * 1000 / speed)
      launch(`redeem:${x.name}`, () => redeem(s.to!, join(dir, `link-${x.name}.txt`), `redeem:${x.name}`, { linkFrom: x.name, role: 'filler' }));
    if (x.exit2 && due(x.exit2.at) && J.has(`dep:${x.name}`) && (!x.spend || J.has(`spend:${x.name}`))) launch(`exit2:${x.name}`, () => exitTo(x.name, BigInt(x.exit2!.amount), `exit2:${x.name}`, { role: 'filler' }));
  }
  // pass-3 flows: each payer wants to pay as soon as its deposit is mature
  for (const p of plan.payments) {
    const x = plan.actors.find((y) => y.name === p.payer)!;
    if (!J.has(`dep:${x.name}`) || !due(x.depositAt + 6 * MIN)) continue;
    const key = `pay:${p.payer}`;
    launch(key, async () => {
      const to = p.kind === 'request' ? async () => ({ kind: 'request' as const, text: (await (await wal(p.to)).createRequest({ amountLamports: BigInt(p.amount) })).text }) : async () => ({ kind: 'claim' as const });
      const r = await payReleased(p.payer, to, BigInt(p.amount), key, { kind: p.kind === 'request' ? 'payment' : 'link', payee: p.to, role: 'pass3' });
      if (r?.claimLink) writeFileSync(join(dir, `link-${p.payer}.txt`), r.claimLink);
    });
    if (p.kind === 'link' && J.has(key) && existsSync(join(dir, `link-${p.payer}.txt`)) && Date.now() >= Date.parse(String(J.get(key)!.at)) + plan.redeemDelay * 1000 / speed)
      launch(`redeem:${p.payer}`, () => redeem(p.to, join(dir, `link-${p.payer}.txt`), `redeem:${p.payer}`, { linkFrom: p.payer, role: 'pass3' }));
    // the payee withdraws at once after the payment reached it (the L3 case)
    if (p.kind === 'request' && J.has(key)) {
      const ek = `exit:${p.to}`;
      if (!J.has(ek) && !running.has(ek)) {
        const amt = BigInt(p.amount) - 650_000n;
        launch(ek, () => exitTo(p.to, (amt / 100_000n) * 100_000n, ek, { role: 'pass3', paidBy: p.payer, received: p.amount }));
      }
    }
  }
  const all = [...plan.payments.map((p) => `pay:${p.payer}`), 'redeem:P4', 'exit:R1', 'exit:R2', 'exit:R3'];
  if (all.every((k) => J.has(k)) && !all.some((k) => running.has(k))) { log(`pass-3 flows done; ${running.size} crowd actions still running`); if (running.size === 0) break; }
  await sleep(5_000);
}
process.exit(0);
