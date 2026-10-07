/**
 * Forensics pass 3, the targeted checks beside the generic harness: each pass-2 method and the new record bodies.
 *   node verify/forensics/pass3/pass3checks.mjs --index <pass3/chain-index.json> --out <pass3/harness/checks-public.json>
 *        [--truth <ground-truth/pass3/truth.json> --scored <ground-truth/pass3/checks-scored.json>]
 * PUBLIC part (chain only, what any attacker computes): same-wallet multi-door deposits, VJS CU bands, exit crowds,
 * deposit X limb shapes per depositor group, record bytes (tag, the X25519 half of the X-Wing ciphertext, the body's
 * 8-byte value slot against its 200 random bytes). SCORED part (reads the truth; never shown to attackers): where each
 * true payer's deposit sits among the deposits before its payment (earliest eligible, newest, exactly K newer), CU by
 * flow type, record bytes by flow type and by code line, own-withdrawal timing.
 */
import { readFileSync, writeFileSync } from 'node:fs';

const KEM = 1120; const TAG = 16; const BODY = 208; const XOFF = TAG + 1088; // X-Wing ct = ML-KEM-768 1,088 | X25519 32

/** chi-square of byte counts against uniform (255 degrees of freedom: mean 255, sd 22.6) */
export function chi2(bytes) {
  const c = new Array(256).fill(0); for (const b of bytes) c[b]++;
  const e = bytes.length / 256; return bytes.length ? Number(c.reduce((s, x) => s + (x - e) ** 2 / e, 0).toFixed(1)) : null;
}
const z255 = (x) => (x === null ? null : Number(((x - 255) / Math.sqrt(510)).toFixed(2)));

export function recordStats(recs) {
  const tag = []; const slot = []; const rest = []; let hiX = 0; let hiXalt = 0; let slotTop3Zero = 0; let slotAllZero = 0;
  for (const h of recs) {
    const r = Buffer.from(h, 'hex');
    tag.push(...r.subarray(0, TAG));
    if (r[XOFF + 31] & 0x80) hiX++;
    if (r[TAG + 31] & 0x80) hiXalt++; // if noble put the X25519 half first
    const b = r.subarray(TAG + KEM, TAG + KEM + BODY);
    slot.push(...b.subarray(0, 8)); rest.push(...b.subarray(8));
    if (b[5] === 0 && b[6] === 0 && b[7] === 0) slotTop3Zero++;
    if (b.subarray(0, 8).every((x) => x === 0)) slotAllZero++;
  }
  const mean = (xs) => (xs.length ? Number((xs.reduce((s, x) => s + x, 0) / xs.length).toFixed(1)) : null);
  return { records: recs.length, tagChi2: chi2(tag), tagZ: z255(chi2(tag)), valueSlotChi2: chi2(slot), valueSlotZ: z255(chi2(slot)), valueSlotMean: mean(slot),
    restChi2: chi2(rest), restZ: z255(chi2(rest)), restMean: mean(rest), slotTop3BytesZero: slotTop3Zero, slotAllZero, x25519TopBitSet: hiX, x25519FirstTopBitSet: hiXalt };
}

const limbShape = (xhex) => { const x = Buffer.from(xhex, 'hex'); return [7, 15, 23, 31].map((i) => x[i] >> 6).join(''); };

export function publicChecks(index) {
  const rows = index.rows.filter((r) => r.ok);
  const deps = rows.filter((r) => r.kind === 'vp_deposit');
  const vjs = rows.filter((r) => r.kind === 'vp_vjs');
  const relayers = new Set(vjs.map((r) => r.feePayer));
  // split deposits: one wallet, several doors within 60 s
  const byW = new Map(); for (const d of deps) { if (!byW.has(d.feePayer)) byW.set(d.feePayer, []); byW.get(d.feePayer).push(d); }
  const split = [];
  for (const [w, ds] of byW) for (let i = 1; i < ds.length; i++) if (ds[i].time - ds[i - 1].time <= 60) split.push({ wallet: w, doors: [ds[i - 1].door, ds[i].door], at: [ds[i - 1].time, ds[i].time], sigs: [ds[i - 1].sig, ds[i].sig] });
  // CU bands
  const cu = (xs) => { const s = xs.map((r) => r.cu).sort((a, b) => a - b); return s.length ? { n: s.length, min: s[0], median: s[s.length >> 1], max: s.at(-1) } : null; };
  const internal = vjs.filter((r) => relayers.has(r.recipient)); const exits = vjs.filter((r) => !relayers.has(r.recipient));
  // exit crowds: other exits within 1 h and 2 h of each exit
  const exitCrowd = exits.map((e) => ({ sig: e.sig, time: e.time, amount: e.recipientDelta, within1h: exits.filter((x) => x !== e && Math.abs(x.time - e.time) <= 3600).length, within2h: exits.filter((x) => x !== e && Math.abs(x.time - e.time) <= 7200).length,
    vjsBefore10m: vjs.filter((x) => x !== e && e.time - x.time >= 0 && e.time - x.time <= 600).length }));
  // deposit X limb top bits (a tool fingerprint if groups differ)
  const shapes = deps.reduce((m, d) => { const s = limbShape(d.x); m[s] = (m[s] ?? 0) + 1; return m; }, {});
  const xDup = deps.length - new Set(deps.map((d) => d.x)).size;
  const doors = deps.reduce((m, d) => ((m[d.door] = (m[d.door] ?? 0) + 1), m), {});
  // transaction shape of a deposit: a wallet that adds its own priority fee signs a third instruction and pays more
  const depositShapes = deps.reduce((m, d) => { const k = `ixs=${d.nIxs} cuPrice=${d.cuPrice === null || d.cuPrice === undefined ? 'none' : 'set'} fee=${d.fee === 5000 ? '5000' : 'other'}`; m[k] ??= { n: 0, wallets: new Set() }; m[k].n++; m[k].wallets.add(d.feePayer); return m; }, {});
  for (const v of Object.values(depositShapes)) v.wallets = v.wallets.size;
  const recs = vjs.flatMap((r) => r.records ?? []);
  return {
    range: { from: index.from, to: index.to, firstSlot: index.firstSlot, lastSlot: index.lastSlot }, counts: { deposits: deps.length, depositors: byW.size, vjs: vjs.length, internal: internal.length, exits: exits.length },
    splitDeposits: split, doors, depositShapes, depositXLimbTopBits: shapes, depositXDuplicates: xDup,
    cu: { internal: cu(internal), exits: cu(exits), withEd25519: cu(vjs.filter((r) => r.ed25519)), byRelayer: Object.fromEntries([...relayers].map((k) => [k, cu(vjs.filter((r) => r.feePayer === k))])) },
    vjsShape: { nKeys: [...new Set(vjs.map((r) => r.nKeys))], vjsAccounts: [...new Set(vjs.map((r) => r.vjsAccounts))], cuLimit: [...new Set(vjs.map((r) => r.cuLimit))], ed25519: vjs.filter((r) => r.ed25519).length, internalDelta: [...new Set(internal.map((r) => r.recipientDelta))] },
    exitCrowd, records: { all: recordStats(recs), first: recordStats(vjs.map((r) => r.records?.[0]).filter(Boolean)), second: recordStats(vjs.map((r) => r.records?.[1]).filter(Boolean)) },
  };
}

export function scoredChecks(index, truth) {
  const rows = index.rows.filter((r) => r.ok);
  const bySig = new Map(rows.map((r) => [r.sig, r]));
  const deps = rows.filter((r) => r.kind === 'vp_deposit').sort((a, b) => a.slot - b.slot);
  const owner = (w) => truth.owners[w] ?? null;
  const payments = [];
  for (const [id, c] of Object.entries(truth.cases)) {
    if (!['static', 'request', 'claim'].includes(c.kind) || !c.sender) continue;
    const t = bySig.get(c.txs[0]); if (!t) continue;
    const before = deps.filter((d) => d.time <= t.time);
    const mine = before.filter((d) => owner(d.feePayer) === c.sender);
    if (!mine.length) { payments.push({ case: id, name: c.name, kind: c.kind, sender: c.sender, note: 'no payer deposit in range' }); continue; }
    const last = mine.at(-1); const first = mine[0];
    const amt = Number(c.amount || 0);
    const eligible = before.filter((d) => d.door >= amt); // a payer whose single door covers the amount
    const newer = before.filter((d) => d.slot > last.slot).length;
    payments.push({ case: id, name: c.name, kind: c.kind, sender: c.sender, run: c.meta?.run ?? null, amount: amt, depositToPayS: t.time - last.time,
      newestBefore: newer === 0, depositsNewerThanPayer: newer, depositsIn10minBefore: before.filter((d) => t.time - d.time <= 600).length,
      payerRankByAge: before.length - before.indexOf(last), crowdBefore: before.length,
      earliestEligible: eligible.length ? owner(eligible[0].feePayer) === c.sender : null, eligibleSingleDoor: eligible.length,
      guard: c.meta?.guardAtRelease ?? null, heldSeconds: c.meta?.heldSeconds ?? null, firstDepositAgeS: t.time - first.time });
  }
  const byType = (f) => Object.entries(truth.cases).filter(([, c]) => f(c)).map(([, c]) => bySig.get(c.txs[0])).filter(Boolean);
  const cuOf = (xs) => { const s = xs.map((r) => r.cu).sort((a, b) => a - b); return s.length ? { n: s.length, min: s[0], median: s[s.length >> 1], max: s.at(-1) } : null; };
  const browser = (c) => c.meta?.run === 'browser';
  const types = { payment: (c) => ['static', 'request'].includes(c.kind), link: (c) => c.kind === 'claim', redemption: (c) => c.kind === 'claim-redeem', exitCase: (c) => c.kind === 'exit' };
  const cu = Object.fromEntries(Object.entries(types).map(([k, f]) => [k, cuOf(byType(f))]));
  const records = Object.fromEntries(Object.entries(types).flatMap(([k, f]) => [[`${k}:WP10f`, recordStats(byType((c) => f(c) && !browser(c)).flatMap((r) => r.records ?? []))], [`${k}:browser`, recordStats(byType((c) => f(c) && browser(c)).flatMap((r) => r.records ?? []))]]));
  records['request:fixed-amount:browser'] = recordStats(byType((c) => c.kind === 'request' && browser(c)).flatMap((r) => r.records ?? []));
  return { payments, cu, records, ownWithdrawals: truth.ownWithdrawals.map((w) => ({ who: w.who, run: w.run, asked: w.asked, heldSeconds: w.heldSeconds ?? null, clickToLandedS: w.clickToLandedS ?? null, paidBy: w.paidBy })) };
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  if (/truth/i.test(flag('out'))) throw new Error('the public checks never write next to the truth');
  const index = JSON.parse(readFileSync(flag('index'), 'utf8'));
  const pub = publicChecks(index);
  writeFileSync(flag('out'), JSON.stringify(pub, null, 1));
  console.log(`public: split ${pub.splitDeposits.length}, X shapes ${JSON.stringify(pub.depositXLimbTopBits)}, records ${JSON.stringify(pub.records.all)}`);
  if (flag('truth')) {
    const sc = scoredChecks(index, JSON.parse(readFileSync(flag('truth'), 'utf8')));
    writeFileSync(flag('scored'), JSON.stringify(sc, null, 1));
    console.log(`scored: ${sc.payments.length} payments; cu ${JSON.stringify(sc.cu)}`);
  }
}

if (process.argv[1]?.endsWith('pass3checks.mjs')) main().catch((e) => { console.error(`error: ${e.message}`); process.exit(2); });
