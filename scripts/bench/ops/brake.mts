/**
 * ops-2026-11-04: the spend brake (vp_brake) from the command line, modelled on scripts/bench/wp10/pause.mts.
 *
 *   status            reads the era config, the Clock sysvar and the deployed program (getAccountInfo only)
 *   engage | release  a dry run by default: the plan (does the link open the on-chain head, what the program would
 *                     write, why it would refuse); the link itself is never printed
 *   --send            sends that one call, only when the plan accepts it, only to a program whose brake counts in
 *                     seconds, only on the cluster named by --cluster (genesis hash checked); no simulation first
 *                     (a simulation hands the link to the RPC without using it)
 *
 *   npx tsx scripts/bench/ops/brake.mts status [--rpc <url> | --rpc-env HELIUS_API_KEY] [--era 0]
 *   npx tsx scripts/bench/ops/brake.mts engage|release (--chain <file> | --link-file <file>) [--rpc ...] [--era 0]
 *       [--margin 60] [--send --payer <keypair> --cluster devnet|mainnet [--log <jsonl>]]
 *
 * --chain: the pause.mts file {links: hex[], used: n}; after a send its `used` follows the on-chain head.
 * --link-file: one hex link held alone (a delegated link opens every later link: hashed forward to the head).
 * A refused call still lands with its link in the clear, and anyone can then use that link for vp_pause or
 * vp_brake: the tool never sends a call its plan refuses. A vp_brake in flight can be front-run by a vp_pause with
 * the same link (anyone who sees it first); the status after the send shows which call won.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { Connection, PublicKey, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
import { args, loadKey, rpcUrl, send } from '../wp10/common.mts';
import { pdas, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import {
  brakeStatus, brakeUnitsOf, chainNext, chainValid, clockOf, linkOpens, planBrake, stepToHead, vpBrake,
  type BrakeStatus, type PauseChain,
} from '../../../packages/pool-core/src/chain/brake.ts';

const GENESIS: Record<string, string> = {
  devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
  mainnet: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
};
const cmd = process.argv[2];
if (!['status', 'engage', 'release'].includes(cmd ?? '')) throw new Error('usage: brake.mts status|engage|release [...] (see the header)');
const a = args(process.argv.slice(3));
const era = BigInt(a.era ?? '0');
const url = a['rpc-env'] ? rpcUrl(a['rpc-env']) : (a.rpc ?? 'https://api.devnet.solana.com');
const conn = new Connection(url, 'confirmed');
const host = new URL(url).host; // never the query string (an RPC key lives there)

async function read(): Promise<{ st: BrakeStatus; clock: ReturnType<typeof clockOf>; units: string; deploySlot: bigint | null }> {
  const [cfg, clk, prog] = await conn.getMultipleAccountsInfo([pdas.config(era), SYSVAR_CLOCK_PUBKEY, ZK_SHIELDED]);
  if (!cfg) throw new Error(`no config account for era ${era} at ${host}`);
  if (!clk) throw new Error('no clock sysvar');
  const clock = clockOf(new Uint8Array(clk.data));
  let units = 'no program';
  let deploySlot: bigint | null = null;
  if (prog && prog.data.length >= 36) {
    const pd = await conn.getAccountInfo(new PublicKey(prog.data.subarray(4, 36)));
    if (pd && pd.data.length > 45) {
      units = brakeUnitsOf(new Uint8Array(pd.data.subarray(45)));
      deploySlot = Buffer.from(pd.data).readBigUInt64LE(4);
    }
  }
  return { st: brakeStatus(new Uint8Array(cfg.data), clock.unixTimestamp), clock, units, deploySlot };
}

const show = (r: Awaited<ReturnType<typeof read>>) => ({
  rpc: host, era: era.toString(), at: new Date().toISOString(),
  slot: r.clock.slot.toString(), unixTimestamp: r.clock.unixTimestamp.toString(),
  program: { id: ZK_SHIELDED.toBase58(), brakeUnits: r.units, deploySlot: r.deploySlot?.toString() ?? null },
  word: r.st.word.toString(), depositsPaused: r.st.depositsPaused,
  brake: {
    end: r.st.end.toString(), active: r.st.active,
    secondsLeft: r.st.active ? (r.st.end - r.clock.unixTimestamp).toString() : '0',
    engageFrom: r.st.engageFrom.toString(), canEngage: r.st.canEngage, canRelease: r.st.canRelease,
  },
  headPrefix: Buffer.from(r.st.head.subarray(0, 4)).toString('hex'),
  pendingConfigAt: r.st.pendingAt.toString(),
});

const before = await read();
if (cmd === 'status') {
  console.log(JSON.stringify(show(before), null, 1));
  process.exit(0);
}

// ---------------- engage | release ----------------
const engage = cmd === 'engage';
let chain: PauseChain | null = null;
let link: Uint8Array;
let index: number | null = null;
if (a.chain) {
  chain = JSON.parse(readFileSync(a.chain, 'utf8')) as PauseChain;
  if (!chainValid(chain)) throw new Error('the chain file has a broken link: refused');
  const stepped = stepToHead(Uint8Array.from(Buffer.from(chain.links[0], 'hex')), before.st.head, chain.links.length);
  if (!stepped) throw new Error('no link of this chain file opens the on-chain head');
  index = stepped.steps;
  link = stepped.preimage;
  const byCounter = chainNext(chain).index;
  if (byCounter !== index) console.error(`note: the file's counter points at link ${byCounter}, the on-chain head at link ${index} (another copy was used)`);
} else if (a['link-file']) {
  const held = Uint8Array.from(Buffer.from(readFileSync(a['link-file'], 'utf8').trim(), 'hex'));
  const stepped = stepToHead(held, before.st.head);
  if (!stepped) throw new Error('the held link does not lead to the on-chain head (already revealed, or another chain)');
  link = stepped.preimage;
} else throw new Error('--chain <file> or --link-file <file>');

const plan = planBrake(before.st, before.clock.unixTimestamp, engage, link, BigInt(a.margin ?? '60'));
const report = {
  ...show(before), call: cmd, linkOpensHead: linkOpens(link, before.st.head), linkIndex: index,
  plan: { ok: plan.ok, reasons: plan.reasons, next: plan.next?.toString() ?? null },
  dryRun: !a.send,
};
if (!a.send) {
  console.log(JSON.stringify(report, null, 1));
  process.exit(plan.ok ? 0 : 2);
}

// ---------------- --send ----------------
const cluster = a.cluster;
if (!cluster || !GENESIS[cluster]) throw new Error('--send needs --cluster devnet|mainnet');
if ((await conn.getGenesisHash()) !== GENESIS[cluster]) throw new Error(`the RPC is not ${cluster}: refused`);
if (before.units !== 'seconds') throw new Error(`the deployed program's brake units are "${before.units}", this tool plans in seconds: refused`);
if (!plan.ok) throw new Error(`the plan refuses: ${plan.reasons.join('; ')}`);
if (!a.payer) throw new Error('--send needs --payer <keypair>');
const payer = loadKey(a.payer);
const s = await send(conn, [vpBrake(payer.publicKey, era, link, engage)], [payer], `vp_brake ${cmd} (word ${before.st.word} -> ${plan.next})`, a.log);
if (chain && a.chain && index !== null) {
  chain.used = chain.links.length - 2 - index + 1;
  writeFileSync(a.chain, JSON.stringify(chain));
}
const after = await read();
console.log(JSON.stringify({ sig: s.sig, cu: s.cu, slot: s.slot, wordBefore: before.st.word.toString(), wordAfter: after.st.word.toString(), expected: plan.next?.toString(), won: after.st.word === plan.next }, null, 1));
