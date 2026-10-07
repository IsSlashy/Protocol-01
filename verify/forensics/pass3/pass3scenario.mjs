/**
 * TRUTH BUILDER for forensics pass 3 (not the attacker): every v2 pool flow of 2026-10-07 from the first production
 * deploy (08:11Z) to the snapshot. Sources: the WP10f crowd run's own ground truth (flows, deposits, actors, plus its
 * journal and plan for the four sends it left "uncertain" at a restart), and a hand-written manifest of the browser
 * and founder flows (ground-truth/pass3/manifest-browser.json: who, which signature prefix, how it was attributed).
 * Every pool transaction of the index must be attributed or listed as unknown.
 *   node verify/forensics/pass3/pass3scenario.mjs --index <pass3/chain-index.json> --wp10f <ground-truth/wp10f>
 *        --live <D:/Protocol-01-HQ/wp10f-live> --manifest <ground-truth/pass3/manifest-browser.json> --cfg <pass3-cfg.json>
 *        --views <pass3 dir> --truth <ground-truth/pass3/truth.json>
 * Writes <views>/{receiver,sender,observer}-view/{public,held}.json and the truth file; nothing else.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildWp10Scenario } from '../wp10scenario.mjs';
import { VIEWPOINTS } from '../views.mjs';

const lines = (p) => readFileSync(p, 'utf8').split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
const json = (p) => JSON.parse(readFileSync(p, 'utf8'));

/** the four WP10f sends the run journalled as "sending" but never recorded (restart): matched to the only unrecorded
 * local-worker VJS that landed after each, in order; F017's exit by its logged schedule (first part at 11:41:18Z) */
export const WP10F_INFERRED = [
  { id: 'spend:F004', at: '2026-10-07T11:15:09Z' }, { id: 'spend:F008', at: '2026-10-07T11:20:50Z' },
  { id: 'spend:F028', at: '2026-10-07T11:33:05Z' }, { id: 'spend:F017', at: '2026-10-07T11:41:18Z', exit: true },
];

export function buildPass3({ index, wp10f, plan, manifest, relayers }) {
  const rows = index.rows;
  const bySig = new Map(rows.map((r) => [r.sig, r]));
  const full = (pre) => { const m = rows.filter((r) => r.sig.startsWith(pre)); if (m.length !== 1) throw new Error(`prefix ${pre}: ${m.length} matches`); return m[0].sig; };
  const depositorOf = (pre) => rows.find((r) => r.kind === 'vp_deposit' && r.feePayer.startsWith(pre))?.feePayer ?? pre;
  const flows = []; const used = new Set(); const owners = {}; const persons = {};
  const own = (w, p) => { if (w) owners[w] = p; };

  // ---- WP10f crowd run ----
  const addr = wp10f.actors.addresses; const roles = wp10f.actors.roles;
  const deps = new Map();
  for (const d of wp10f.deposits) { if (!deps.has(d.actor)) deps.set(d.actor, []); deps.get(d.actor).push(d.sig); own(d.address, d.actor); used.add(d.sig); }
  for (const [n, a] of Object.entries(addr)) { own(a, n); persons[n] = { role: roles[n] ?? (n.startsWith('H') ? 'test-setup hop (WP10f funding intermediate)' : 'receiver'), run: 'WP10f', site: 'local worker (WP10f lane code)' }; }
  const sigOf = (f) => (f.tx?.sig ? [f.tx.sig] : []).concat((f.parts ?? []).map((p) => p?.tx?.sig).filter(Boolean));
  const recorded = wp10f.flows.filter((f) => sigOf(f).length);
  const unrec = rows.filter((r) => r.kind === 'vp_vjs' && r.ok && r.feePayer === relayers.local && !recorded.some((f) => sigOf(f).includes(r.sig))).sort((a, b) => a.slot - b.slot);
  const planned = new Map(plan.actors.map((a) => [a.name, a]));
  for (const inf of WP10F_INFERRED) {
    const t = Date.parse(inf.at) / 1000;
    const r = unrec.find((x) => !used.has(x.sig) && x.time >= t - 10 && (inf.exit ? x.recipient !== relayers.local : x.recipient === relayers.local));
    if (!r) continue;
    const who = inf.id.split(':')[1]; const sp = planned.get(who).spend;
    used.add(r.sig);
    recorded.push(sp.kind === 'exit'
      ? { id: inf.id, kind: 'exit', from: who, to: r.recipient, asked: sp.amount, parts: [{ tx: { sig: r.sig } }], inferred: inf.at }
      : { id: inf.id, kind: sp.kind === 'link' ? 'link' : 'payment', from: who, payee: sp.kind === 'link' ? null : sp.to, amount: sp.amount, tx: { sig: r.sig }, inferred: inf.at });
  }
  const linkHolder = new Map(recorded.filter((f) => f.kind === 'redemption').map((f) => [f.linkFrom, f.holder]));
  const paidTo = new Map(); // person -> [{ from, time }]
  for (const f of recorded) {
    const s = sigOf(f); s.forEach((x) => used.add(x));
    const at = bySig.get(s[0])?.time ?? null;
    const id = `f-${f.id.replace(':', '-')}`;
    if (f.kind === 'payment' || f.kind === 'link') {
      const to = f.kind === 'payment' ? f.payee : (linkHolder.get(f.from) ?? null);
      if (to) { if (!paidTo.has(to)) paidTo.set(to, []); paidTo.get(to).push({ from: f.from, time: at }); }
      flows.push({ id, kind: f.kind === 'payment' ? (f.from.startsWith('P') ? 'request' : 'static') : 'claim', txs: s, poolTxs: s, amount: f.amount, fee: 0,
        sender: { person: f.from, wallets: addr[f.from] ? [addr[f.from]] : [], txs: deps.get(f.from) ?? [] }, receiver: { person: to ?? `${f.from}-link-unredeemed`, wallets: to && addr[to] ? [addr[to]] : [] },
        meta: { run: 'WP10f', inferred: f.inferred ?? null, guardAtRelease: f.guardAtRelease ?? null, heldSeconds: f.heldSeconds ?? null } });
    } else if (f.kind === 'redemption') {
      flows.push({ id, kind: 'claim-redeem', txs: s, poolTxs: s, amount: null, fee: 0, origin: { person: f.linkFrom, wallets: addr[f.linkFrom] ? [addr[f.linkFrom]] : [], txs: deps.get(f.linkFrom) ?? [] },
        sender: { person: f.holder, wallets: [] }, meta: { run: 'WP10f' } });
      if (!paidTo.has(f.holder)) paidTo.set(f.holder, []); paidTo.get(f.holder).push({ from: f.linkFrom, time: at });
    }
  }
  const ownWithdrawals = []; const exits = [];
  for (const f of recorded.filter((x) => x.kind === 'exit')) exits.push({ who: f.from, to: f.to, sigs: sigOf(f), asked: f.asked, run: 'WP10f', inferred: f.inferred ?? null, heldSeconds: f.heldSeconds ?? null });

  // ---- browser and founder flows (manifest) ----
  for (const [p, v] of Object.entries(manifest.persons)) { persons[p] = { role: v.role, site: v.site ?? null }; for (const w of v.wallets) own(depositorOf(w), p); for (const w of [...(v.exitWallets ?? []), ...(v.testSetupWallets ?? [])]) own(w, p); }
  const mdeps = new Map();
  for (const d of manifest.deposits) { const s = full(d.sig); used.add(s); if (!mdeps.has(d.person)) mdeps.set(d.person, []); mdeps.get(d.person).push(s); }
  const wal = (p) => manifest.persons[p].wallets.map(depositorOf);
  for (const f of manifest.flows) {
    const s = full(f.sig); used.add(s);
    const at = bySig.get(s).time;
    const meta = { run: 'browser', site: manifest.persons[f.from]?.site ?? null, attribution: f.attribution, amountSource: f.amountSource ?? null };
    if (f.kind === 'exit') { exits.push({ who: f.holder, to: f.to, sigs: [s], asked: f.amount, run: 'browser', origin: f.origin, clickToLandedS: f.clickToLandedS ?? null, control: f.control ?? null }); continue; }
    if (f.kind === 'claim-redeem') {
      flows.push({ id: f.id, kind: 'claim-redeem', txs: [s], poolTxs: [s], amount: f.amount, fee: 0, origin: { person: f.from, wallets: wal(f.from), txs: mdeps.get(f.from) ?? [] }, sender: { person: f.holder, wallets: [] }, meta });
      if (!paidTo.has(f.holder)) paidTo.set(f.holder, []); paidTo.get(f.holder).push({ from: f.from, time: at });
      continue;
    }
    const to = f.to ?? `${f.from}-link-unredeemed`;
    if (f.kind !== 'claim' && f.to) { if (!paidTo.has(f.to)) paidTo.set(f.to, []); paidTo.get(f.to).push({ from: f.from, time: at }); }
    flows.push({ id: f.id, kind: f.kind === 'self' ? 'static' : f.kind, txs: [s], poolTxs: [s], amount: f.amount, fee: 0,
      sender: { person: f.from, wallets: wal(f.from), txs: mdeps.get(f.from) ?? [] }, receiver: { person: to, wallets: f.to && manifest.persons[f.to] ? wal(f.to) : [] }, meta });
  }

  // ---- exits: a case when the money came at least partly from someone else; own-funds exits go to the timing table ----
  for (const e of exits) {
    const t = bySig.get(e.sigs[0])?.time ?? null;
    const from = [...new Set((paidTo.get(e.who) ?? []).filter((x) => x.time !== null && t !== null && x.time < t && x.from !== e.who).map((x) => x.from))];
    const origin = e.origin && e.origin !== e.who ? e.origin : from[0] ?? null;
    own(e.to, e.who);
    const row = { who: e.who, to: e.to, sigs: e.sigs, landed: t, asked: e.asked, paidBy: from, run: e.run, inferred: e.inferred ?? null, heldSeconds: e.heldSeconds, clickToLandedS: e.clickToLandedS ?? null, control: e.control ?? null };
    if (!origin) { ownWithdrawals.push(row); if (!e.control) continue; }
    const o = origin ?? e.who;
    flows.push({ id: `exit-${e.who}-${e.sigs[0].slice(0, 6)}`, kind: 'exit', txs: e.sigs, poolTxs: e.sigs, amount: e.asked, fee: 0, given: [e.to], control: e.control ?? undefined,
      origin: { person: o, wallets: (wal0(o)) , txs: [] }, sender: { person: e.who, wallets: [] }, receiver: { person: `${e.who}-exit`, wallets: [e.to] }, meta: { run: e.run, mixed: from.length > 1 || !!(e.origin && from.length) } });
  }
  function wal0(p) { return manifest.persons[p] ? wal(p) : addr[p] ? [addr[p]] : []; }

  // ---- everything else in the index ----
  const crowd = rows.filter((r) => r.kind === 'vp_deposit' && !used.has(r.sig));
  const unknown = rows.filter((r) => (r.kind === 'vp_vjs' || r.kind === 'vp_deposit') && !used.has(r.sig) && !crowd.includes(r));
  return { flows, owners, persons, ownWithdrawals, crowdDeposits: crowd.map((r) => ({ sig: r.sig, wallet: r.feePayer, door: r.door, time: r.time })), unknown: unknown.map((r) => r.sig) };
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const cfg = json(flag('cfg'));
  const index = json(flag('index'));
  const W = flag('wp10f');
  const wp10f = { flows: lines(join(W, 'flows.jsonl')), deposits: lines(join(W, 'deposits.jsonl')), actors: json(join(W, 'actors.json')) };
  const plan = json(join(flag('live'), 'plan.json'));
  const manifest = json(flag('manifest'));
  const b = buildPass3({ index, wp10f, plan, manifest, relayers: { local: cfg.keys.relayerLocal, railway: cfg.keys.relayerRailway } });
  // the hotfix proof crowd (c01-c21) are the only deposits left: label them as test-setup crowd
  const crowdSet = new Set(lines(manifest.crowd.log).filter((l) => l.kind === 'crowd-deposit').map((l) => l.signature));
  const crowdOk = b.crowdDeposits.filter((d) => crowdSet.has(d.sig));
  const left = b.crowdDeposits.filter((d) => !crowdSet.has(d.sig));
  crowdOk.forEach((d, i) => { b.owners[d.wallet] = `crowd-c${i + 1}`; });
  const sc = buildWp10Scenario({ flows: b.flows, programs: cfg.programs, infra: cfg.infra, chain: 'rpc', cfg: { ...cfg.attack, snapshot: cfg.snapshot } });
  Object.assign(sc.truth.owners, b.owners);
  for (const f of b.flows) if (sc.truth.cases[f.id]) Object.assign(sc.truth.cases[f.id], { meta: f.meta ?? null, txs: f.txs });
  sc.truth.persons = b.persons; sc.truth.ownWithdrawals = b.ownWithdrawals; sc.truth.notLanded = manifest.notLanded;
  sc.truth.testSetup = { crowdDeposits: crowdOk.length, crowdLabel: manifest.crowd.label, wp10fFillers: 'F001-F115 and hops H1-H5 (WP10f ground truth funding.jsonl)', edges: ['bench -> intermediates -> every browser payer (fund logs)', 'IA wallet GwWVHAZM funded IL wallet AUS4oCDu directly (iproute fund-L.log)', 'intermediate CwtcNi funded IA and IB', 'IB1 funded SPA and crowd c01-c10', ...Object.entries(manifest.persons).filter(([, v]) => v.testSetupNote).map(([p, v]) => `${p}: ${v.testSetupWallets.join(', ')}: ${v.testSetupNote}`)] };
  sc.truth.unknown = [...b.unknown, ...left.map((d) => d.sig)];
  sc.truth.unknownNote = manifest.unknownNote ?? null;
  // the views carry opaque case ids in chain order (a name like "pay-IA-IRA" would hand the attacker the pair)
  const slotOf = new Map(index.rows.map((r) => [r.sig, r.slot]));
  const order = [...sc.cases].sort((x, y) => (slotOf.get(sc.truth.cases[x.id].txs[0]) ?? 0) - (slotOf.get(sc.truth.cases[y.id].txs[0]) ?? 0));
  const rename = new Map(order.map((c, i) => [c.id, `c${String(i + 1).padStart(2, '0')}`]));
  sc.truth.cases = Object.fromEntries(Object.entries(sc.truth.cases).map(([k, v]) => [rename.get(k), { name: k, ...v }]));
  sc.cases = order.map((c) => ({ ...c, id: rename.get(c.id) }));
  for (const v of VIEWPOINTS) {
    const d = join(flag('views'), `${v}-view`); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'public.json'), JSON.stringify({ chain: 'rpc', cfg: sc.public.cfg }, null, 1));
    writeFileSync(join(d, 'held.json'), JSON.stringify(sc.cases.filter((c) => c[v]).map((c) => ({ case: c.id, ...c[v] })), null, 1));
  }
  writeFileSync(flag('truth'), JSON.stringify(sc.truth, null, 1));
  const kinds = Object.values(sc.truth.cases).reduce((m, c) => ((m[c.kind] = (m[c.kind] ?? 0) + 1), m), {});
  console.log(`pass-3: ${sc.cases.length} cases ${JSON.stringify(kinds)}; own withdrawals ${b.ownWithdrawals.length}; crowd deposits ${crowdOk.length}; unknown ${sc.truth.unknown.length}`);
}

if (process.argv[1]?.endsWith('pass3scenario.mjs')) main().catch((e) => { console.error(`error: ${e.message}`); process.exit(2); });
