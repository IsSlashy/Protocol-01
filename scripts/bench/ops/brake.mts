/**
 * The spend brake (vp_brake) from the command line. ops 2026-11-04, then ops-3 for decision D7 (the brake has its
 * own hash chain, committed with the pause chain's head in C_PAUSE_HEAD; vp_brake has no flag: free, a call engages
 * for 48 h; engaged, it releases now; in the cooldown, it changes nothing).
 *
 *   status                 reads the era config, the Clock sysvar and the deployed program; --heads also reads
 *                          the config's recent calls and prints the two current heads (public values)
 *   engage | release | any a dry run by default: does the link open the commitment with the pause head, what the
 *                          state makes of the call now, why it would not be sent; the link is never printed.
 *                          `any` accepts whatever the state gives (to land a link that is already public)
 *   --send                 sends that one call, only when the plan accepts it, only to a D7 build, only on the
 *                          cluster named by --cluster (genesis hash checked); no simulation first (a simulation
 *                          hands the link to the RPC without using it). A failed send is re-sent at once (--tries,
 *                          3): its link may be public, and whoever lands it first gets the effect the state gives it
 *   commit                 prints SHA-256(tag || pause head || brake head) for vp_init_era (--pause-head, --brake-head)
 *   new-chain              writes a new chain file (--out, never over an existing file; --links N) and prints its head
 *
 *   npx tsx scripts/bench/ops/brake.mts status [--rpc <url> | --rpc-env HELIUS_API_KEY] [--era 0] [--heads] [--history 100]
 *   npx tsx scripts/bench/ops/brake.mts engage|release|any (--chain <file> | --link-file <file>)
 *       [--other-head <hex> | --other-chain <file>] [--rpc ...] [--era 0]
 *       [--send --payer <keypair> --cluster devnet|mainnet [--log <jsonl>] [--tries 3]]
 *
 * --chain: a chain file {links: hex[], used: n} (links[i + 1] = sha256(links[i]), head = the last); the commitment,
 * not the counter, says which link is next; after a send the counter follows. --link-file: one hex link held alone
 * (a delegated link opens every later link: hashed forward). The pause head: --other-head, --other-chain (the pause
 * chain file), or by default the config's history (the last vp_pause, vp_brake or vp_pause_convert carries it).
 *
 * Two holders who mean to engage at the same moment would engage and release: one sender at a time (runbook 5.4).
 */
import { pdas } from '../../../packages/pool-core/src/chain/ix.ts';
import {
  BRAKE_SECS, fromHex32, heads, pauseCommit, planBrake, toHex, vpBrake, type BrakeIntent,
} from '../../../packages/pool-core/src/chain/brake.ts';
import { loadKey } from '../wp10/common.mts';
import { ctxOf, headsFromHistory, locate, newChain, otherHeads, ownLinks, readView, saveUsed, sendLink, showView } from './chains.mts';

const cmd = process.argv[2] ?? '';
if (!['status', 'engage', 'release', 'any', 'commit', 'new-chain'].includes(cmd)) throw new Error('usage: brake.mts status|engage|release|any|commit|new-chain [...] (see the header)');

if (cmd === 'commit' || cmd === 'new-chain') {
  const ctx = ctxOf(process.argv.slice(3));
  if (cmd === 'commit') {
    const c = pauseCommit(fromHex32(ctx.a['pause-head'] ?? ''), fromHex32(ctx.a['brake-head'] ?? ''));
    console.log(JSON.stringify({ commitment: toHex(c) }));
  } else {
    if (!ctx.a.out) throw new Error('--out <file>');
    console.log(JSON.stringify(newChain(ctx.a.out, Number(ctx.a.links ?? 1001))));
  }
  process.exit(0);
}

const ctx = ctxOf(process.argv.slice(3));
const a = ctx.a;
const before = await readView(ctx);

if (cmd === 'status') {
  const out: Record<string, unknown> = showView(ctx, before);
  if (a.heads) {
    const hist = await headsFromHistory(ctx, Number(a.history ?? 100));
    const h = hist.find((x) => toHex(pauseCommit(x.pauseHead, x.brakeHead)) === toHex(before.st.commitment));
    out.heads = h ? { pause: toHex(h.pauseHead), brake: toHex(h.brakeHead), from: h.sig } : `not found in the last ${a.history ?? 100} calls (no call since vp_init_era, or the config is not D7)`;
  }
  console.log(JSON.stringify(out, null, 1));
  process.exit(0);
}

// ---------------- engage | release | any ----------------
const intent = cmd as BrakeIntent;
const own = ownLinks(a);
const others = await otherHeads(ctx, 'brake');
const loc = locate('brake', own, others, before.st.commitment);
if (!loc) throw new Error('no link of yours opens the commitment with a known pause head (pass --other-head, or check the chain file)');
const plan = planBrake(before.st, before.clock.unixTimestamp, intent, loc.link, loc.otherHead);
const report = {
  ...showView(ctx, before), call: `vp_brake (${cmd})`, linkIndex: loc.index,
  plan: { ok: plan.ok, step: plan.step, reasons: plan.reasons, notes: plan.notes, next: plan.next?.toString() ?? null },
  dryRun: !a.send,
};
if (!a.send) {
  console.log(JSON.stringify(report, null, 1));
  process.exit(plan.ok ? 0 : 2);
}

// ---------------- --send ----------------
if (!a.payer) throw new Error('--send needs --payer <keypair>');
const r = await sendLink(ctx, {
  chain: 'brake', what: `vp_brake ${cmd}`, link: loc.link, payer: loadKey(a.payer), cluster: a.cluster, log: a.log,
  tries: Number(a.tries ?? 3),
  plan: (v, ph) => planBrake(v.st, v.clock.unixTimestamp, intent, loc.link, ph),
  ix: (payer, ph) => vpBrake(payer, ctx.era, loc.link, ph),
});
const afterOthers = await otherHeads(ctx, 'brake');
const landed = afterOthers.some((ph) => heads('brake', loc.link, ph, r.after.st.commitment));
if (landed) saveUsed(own.path, own.file, loc.index);
const w0 = r.before.st.word;
const w1 = r.after.st.word;
const [e0, e1] = [w0 >> 1n, w1 >> 1n];
const did = e1 === e0 ? 'the brake did not change (cooldown, or the link did not land)' : e1 > r.after.clock.unixTimestamp ? `engaged until unix ${e1}` : `released at unix ${e1}`;
console.log(JSON.stringify({
  config: pdas.config(ctx.era).toBase58(), sig: r.sent?.sig ?? null, cu: r.sent?.cu ?? null, attempts: r.attempts,
  linkLanded: landed, wordBefore: w0.toString(), wordAfter: w1.toString(), did, asked: cmd, stopped: r.stopped ?? null,
  brakeSecs: BRAKE_SECS.toString(),
}, null, 1));
process.exit(landed && !r.stopped ? 0 : 3);
