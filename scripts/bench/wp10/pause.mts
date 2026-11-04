/**
 * The deposit pause of the v2 pool (vp_pause), and the one-time move of a pre-D7 devnet config to two chains
 * (vp_pause_convert). Since decision D7 (2026-11-04) the pause has its own hash chain, committed with the brake
 * chain's head in C_PAUSE_HEAD; vp_pause(link, brake head) toggles the deposit pause and consumes the link. The pause
 * blocks deposits, migrate_v1 and sweep_migrate; payments and exits (vp_vjs) keep working. The shared I/O, the
 * re-send after a failure and the rules on links and keys are those of scripts/bench/ops/chains.mts.
 *
 *   pause | resume  a dry run by default (does the link open the commitment with the brake head, is the toggle the
 *                   one asked); --send sends it, only when the plan accepts it, re-sent at once after a failure
 *   convert         devnet only, signed by the config authority: --chain is the old shared chain (its next link opens
 *                   the plain head), --brake-head or --brake-chain the new brake chain's head; a dry run by default
 *
 *   npx tsx scripts/bench/wp10/pause.mts pause|resume --chain <file> [--other-head <hex> | --other-chain <file>]
 *       [--rpc <url> | --rpc-env HELIUS_API_KEY] [--era 0] [--send --payer <keypair> --cluster devnet|mainnet [--log <jsonl>]]
 *   npx tsx scripts/bench/wp10/pause.mts convert --chain <old chain file> (--brake-head <hex> | --brake-chain <file>)
 *       [--rpc ...] [--send --payer <config authority keypair> --cluster devnet [--log <jsonl>]]
 */
import {
  fromHex32, heads, pauseCommit, planConvert, planPause, stepToHead, toHex, vpPause, vpPauseConvert, type PauseIntent,
} from '../../../packages/pool-core/src/chain/brake.ts';
import { loadKey, send } from './common.mts';
import { ctxOf, GENESIS, loadChain, locate, otherHeads, ownLinks, readView, saveUsed, sendLink, showView } from '../ops/chains.mts';

const cmd = process.argv[2] ?? '';
if (!['pause', 'resume', 'convert'].includes(cmd)) throw new Error('usage: pause.mts pause|resume|convert [...] (see the header)');
const ctx = ctxOf(process.argv.slice(3));
const a = ctx.a;
const before = await readView(ctx);

if (cmd === 'convert') {
  const old = loadChain(a.chain ?? '');
  const brakeHead = a['brake-head'] ? fromHex32(a['brake-head']) : a['brake-chain'] ? loadChain(a['brake-chain']).links.at(-1)! : null;
  if (!brakeHead) throw new Error('--brake-head <hex> or --brake-chain <file>');
  const stepped = stepToHead(old.links[0], before.st.commitment, old.links.length);
  const genesis = await ctx.conn.getGenesisHash();
  const plan = stepped
    ? planConvert(before.st, stepped.preimage, brakeHead, { convert: before.convert, mainnet: genesis === GENESIS.mainnet })
    : { ok: false, reasons: ['no link of this file opens the plain head (already converted, or another chain)'], notes: [], next: null, step: null };
  const report = { ...showView(ctx, before), call: 'vp_pause_convert', linkIndex: stepped?.steps ?? null, brakeHead: toHex(brakeHead), plan, dryRun: !a.send };
  if (!a.send) {
    console.log(JSON.stringify(report, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 1));
    process.exit(plan.ok ? 0 : 2);
  }
  if (a.cluster !== 'devnet' || genesis !== GENESIS.devnet) throw new Error('convert is devnet only (--cluster devnet, genesis hash checked)');
  if (!plan.ok || !stepped) throw new Error(`the plan refuses: ${plan.reasons.join('; ')}`);
  if (!a.payer) throw new Error('--send needs --payer <config authority keypair>');
  // A failed convert reveals the old link, but only the authority can land it (the program checks the signer), so no
  // re-send race: read the state and run again.
  const authority = loadKey(a.payer);
  const s = await send(ctx.conn, [vpPauseConvert(authority.publicKey, ctx.era, stepped.preimage, brakeHead)], [authority], 'vp_pause_convert', a.log);
  const after = await readView(ctx);
  const done = heads('pause', stepped.preimage, brakeHead, after.st.commitment);
  if (done) saveUsed(a.chain, old.file, stepped.steps);
  console.log(JSON.stringify({ sig: s.sig, cu: s.cu, converted: done, commitmentPrefix: toHex(after.st.commitment.subarray(0, 4)), expectedPrefix: toHex(pauseCommit(stepped.preimage, brakeHead).subarray(0, 4)) }, null, 1));
  process.exit(done ? 0 : 3);
}

// ---------------- pause | resume ----------------
const intent = cmd as PauseIntent;
const own = ownLinks(a);
const others = await otherHeads(ctx, 'pause');
const loc = locate('pause', own, others, before.st.commitment);
if (!loc) throw new Error('no link of yours opens the commitment with a known brake head (pass --other-head, or check the chain file)');
const plan = planPause(before.st, intent, loc.link, loc.otherHead);
if (!a.send) {
  console.log(JSON.stringify({ ...showView(ctx, before), call: `vp_pause (${cmd})`, linkIndex: loc.index, plan: { ...plan, next: plan.next?.toString() ?? null }, dryRun: true }, null, 1));
  process.exit(plan.ok ? 0 : 2);
}
if (!a.payer) throw new Error('--send needs --payer <keypair>');
const r = await sendLink(ctx, {
  chain: 'pause', what: `vp_pause ${cmd}`, link: loc.link, payer: loadKey(a.payer), cluster: a.cluster, log: a.log,
  tries: Number(a.tries ?? 3),
  plan: (v, bh) => planPause(v.st, intent, loc.link, bh),
  ix: (payer, bh) => vpPause(payer, ctx.era, loc.link, bh),
});
const landed = (await otherHeads(ctx, 'pause')).some((bh) => heads('pause', loc.link, bh, r.after.st.commitment));
if (landed) saveUsed(own.path, own.file, loc.index);
console.log(JSON.stringify({
  sig: r.sent?.sig ?? null, cu: r.sent?.cu ?? null, attempts: r.attempts, linkLanded: landed,
  pausedBefore: r.before.st.depositsPaused, pausedAfter: r.after.st.depositsPaused, asked: cmd, stopped: r.stopped ?? null,
  at: new Date().toISOString(),
}, null, 1));
process.exit(landed && !r.stopped ? 0 : 3);
