/**
 * ops-3 (2026-11-04): the I/O that brake.mts and pause.mts share under decision D7 (two hash chains, the deposit
 * pause and the spend brake, committed in C_PAUSE_HEAD as SHA-256(tag || pause head || brake head)).
 *
 * - readView: the era config, the Clock sysvar and the deployed program (getMultipleAccountsInfo, getAccountInfo).
 * - otherHeads: candidates for the other chain's current head, from --other-head <hex>, --other-chain <file>, or the
 *   config's recent history (getSignaturesForAddress, getTransactions: the last vp_pause, vp_brake or
 *   vp_pause_convert carries both heads in its data). Heads are public: a head opens nothing, only the link under it
 *   does. Every candidate is checked against the on-chain commitment before use.
 * - sendLink: sends one call that reveals a link, only when its plan accepts it. If the send fails after the link
 *   may have gone out (a failed transaction lands with its arguments in the clear), it re-reads the state and
 *   re-sends the same link at once, so the holder rather than whoever copies it decides when it lands; it stops
 *   instead when the state would now give the link another effect than the one asked (and says so).
 *
 * Read-only by default; the only write is the one call --send asks for. Key files are read by path, never printed;
 * links are never printed (only their index in a chain file); the RPC URL's query string (an API key) is never printed.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { Connection, PublicKey, SYSVAR_CLOCK_PUBKEY, type Keypair, type TransactionInstruction } from '@solana/web3.js';
import { args, rpcUrl, send, type Sent } from '../wp10/common.mts';
import { pdas, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import {
  brakeBuildOf, chainValid, clockOf, fromHex32, guardStatus, hasConvert, headsAfter, heads, nextLinkIn, opens,
  stepTo, toHex, usedAfter, type BrakeBuild, type Chain, type ChainFile, type GuardStatus, type Plan,
} from '../../../packages/pool-core/src/chain/brake.ts';
import { sha256 } from '@noble/hashes/sha2.js';

export const GENESIS: Record<string, string> = {
  devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
  mainnet: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
};

export interface Ctx { a: Record<string, string>; era: bigint; conn: Connection; host: string; config: PublicKey }

export function ctxOf(argv: string[]): Ctx {
  const a = args(argv);
  const era = BigInt(a.era ?? '0');
  const url = a['rpc-env'] ? rpcUrl(a['rpc-env']) : (a.rpc ?? 'https://api.devnet.solana.com');
  return { a, era, conn: new Connection(url, 'confirmed'), host: new URL(url).host, config: pdas.config(era) };
}

export interface View { st: GuardStatus; clock: { slot: bigint; unixTimestamp: bigint }; build: BrakeBuild | 'no program'; convert: boolean; deploySlot: bigint | null }

export async function readView(ctx: Ctx): Promise<View> {
  const [cfg, clk, prog] = await ctx.conn.getMultipleAccountsInfo([ctx.config, SYSVAR_CLOCK_PUBKEY, ZK_SHIELDED]);
  if (!cfg) throw new Error(`no config account for era ${ctx.era} at ${ctx.host}`);
  if (!clk) throw new Error('no clock sysvar');
  const clock = clockOf(new Uint8Array(clk.data));
  let build: View['build'] = 'no program';
  let convert = false;
  let deploySlot: bigint | null = null;
  if (prog && prog.data.length >= 36) {
    const pd = await ctx.conn.getAccountInfo(new PublicKey(prog.data.subarray(4, 36)));
    if (pd && pd.data.length > 45) {
      const elf = new Uint8Array(pd.data.subarray(45));
      build = brakeBuildOf(elf);
      convert = hasConvert(elf);
      deploySlot = Buffer.from(pd.data).readBigUInt64LE(4);
    }
  }
  return { st: guardStatus(new Uint8Array(cfg.data), clock.unixTimestamp), clock, build, convert, deploySlot };
}

export function showView(ctx: Ctx, v: View) {
  const st = v.st;
  return {
    rpc: ctx.host, era: ctx.era.toString(), at: new Date().toISOString(),
    slot: v.clock.slot.toString(), unixTimestamp: v.clock.unixTimestamp.toString(),
    program: { id: ZK_SHIELDED.toBase58(), brakeBuild: v.build, pauseConvert: v.convert, deploySlot: v.deploySlot?.toString() ?? null },
    word: st.word.toString(), depositsPaused: st.depositsPaused,
    brake: {
      end: st.end.toString(), active: st.active,
      secondsLeft: st.active ? (st.end - v.clock.unixTimestamp).toString() : '0',
      engageFrom: st.engageFrom.toString(), aCallNow: st.step,
    },
    commitmentPrefix: toHex(st.commitment.subarray(0, 4)),
    config: { pDelay: st.pDelay.toString(), pendingAt: st.pendingAt.toString(), pendingLegacy: st.pendingLegacy },
  };
}

/** a chain file, checked link by link before any use */
export function loadChain(path: string): { file: ChainFile; links: Uint8Array[] } {
  const file = JSON.parse(readFileSync(path, 'utf8')) as ChainFile;
  if (!Array.isArray(file.links) || file.links.length < 2) throw new Error(`${path}: {links: hex[], used: n}`);
  if (!chainValid(file)) throw new Error(`${path}: a broken link, refused`);
  return { file, links: file.links.map(fromHex32) };
}

/** the heads the config's recent calls left, newest first (each still to be checked against the commitment) */
export async function headsFromHistory(ctx: Ctx, limit: number): Promise<{ pauseHead: Uint8Array; brakeHead: Uint8Array; sig: string; ok: boolean }[]> {
  const sigs = await ctx.conn.getSignaturesForAddress(ctx.config, { limit });
  const out: { pauseHead: Uint8Array; brakeHead: Uint8Array; sig: string; ok: boolean }[] = [];
  for (let i = 0; i < sigs.length; i += 50) {
    const batch = sigs.slice(i, i + 50);
    const txs = await ctx.conn.getTransactions(batch.map((s) => s.signature), { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    txs.forEach((t, k) => {
      if (!t) return;
      const m = t.transaction.message;
      const keys = m.staticAccountKeys;
      for (const ix of m.compiledInstructions) {
        if (!keys[ix.programIdIndex]?.equals(ZK_SHIELDED)) continue;
        if (!keys[ix.accountKeyIndexes[1]]?.equals(ctx.config)) continue;
        const h = headsAfter(ix.data);
        if (h) out.push({ pauseHead: h.pauseHead, brakeHead: h.brakeHead, sig: batch[k].signature, ok: !t.meta?.err });
      }
    });
  }
  return out;
}

/** candidates for the other chain's head: --other-head, --other-chain (every link), else the config's history */
export async function otherHeads(ctx: Ctx, chain: Chain): Promise<Uint8Array[]> {
  const a = ctx.a;
  if (a['other-head']) return [fromHex32(a['other-head'])];
  if (a['other-chain']) return loadChain(a['other-chain']).links.slice().reverse();
  const hist = await headsFromHistory(ctx, Number(a.history ?? 100));
  return hist.map((h) => (chain === 'brake' ? h.pauseHead : h.brakeHead));
}

/** our next link (from a chain file or a held link hashed forward) and the other head, both opening the commitment */
export function locate(chain: Chain, own: { links?: Uint8Array[]; held?: Uint8Array }, others: Uint8Array[], commitment: Uint8Array, maxSteps = 100_000):
  { link: Uint8Array; index: number | null; otherHead: Uint8Array } | null {
  for (const otherHead of others) {
    if (own.links) {
      const r = nextLinkIn(chain, own.links, otherHead, commitment);
      if (r) return { link: r.link, index: r.index, otherHead };
    } else if (own.held) {
      const r = stepTo(own.held, (y) => opens(chain, y, otherHead, commitment), maxSteps);
      if (r) return { link: r.preimage, index: null, otherHead };
    }
  }
  return null;
}

/** the operator's own link source: --chain <file> or --link-file <file> (one hex link held alone) */
export function ownLinks(a: Record<string, string>): { links?: Uint8Array[]; held?: Uint8Array; file?: ChainFile; path?: string } {
  if (a.chain) {
    const c = loadChain(a.chain);
    return { links: c.links, file: c.file, path: a.chain };
  }
  if (a['link-file']) return { held: fromHex32(readFileSync(a['link-file'], 'utf8').trim()) };
  throw new Error('--chain <file> or --link-file <file>');
}

/** a new chain file of n links (n - 1 calls), written only where no file exists; prints the head, never a link */
export function newChain(path: string, n: number): { head: string; links: number } {
  if (!Number.isInteger(n) || n < 2 || n > 1_000_000) throw new Error('--links: 2 to 1,000,000');
  const links: Uint8Array[] = [Uint8Array.from(randomBytes(32))];
  while (links.length < n) links.push(sha256(links[links.length - 1]));
  writeFileSync(path, JSON.stringify({ links: links.map(toHex), used: 0 }), { flag: 'wx', mode: 0o600 });
  return { head: toHex(links[links.length - 1]), links: n };
}

export interface SendResult { sent?: Sent; attempts: number; before: View; after: View; landed: boolean; stopped?: string[] }

/**
 * One call that reveals `link`, re-sent at once after a failure. Nothing is sent when the first plan refuses.
 * Returns when the link heads its chain (landed, by this call or a copy), or stops when a later plan refuses.
 */
export async function sendLink(ctx: Ctx, o: {
  chain: Chain; what: string; link: Uint8Array; payer: Keypair; cluster: string; log?: string; tries?: number;
  plan: (v: View, otherHead: Uint8Array) => Plan;
  ix: (payer: PublicKey, otherHead: Uint8Array) => TransactionInstruction;
}): Promise<SendResult> {
  if (!GENESIS[o.cluster]) throw new Error('--send needs --cluster devnet|mainnet');
  if ((await ctx.conn.getGenesisHash()) !== GENESIS[o.cluster]) throw new Error(`the RPC is not ${o.cluster}: refused`);
  const tries = o.tries ?? 3;
  const first = await readView(ctx);
  for (let attempt = 0; attempt < tries; attempt++) {
    const v = attempt === 0 ? first : await readView(ctx);
    if (v.build !== 'd7') throw new Error(`the deployed program's build is "${v.build}", this tool speaks D7: refused`);
    const others = await otherHeads(ctx, o.chain);
    if (attempt > 0 && others.some((oh) => heads(o.chain, o.link, oh, v.st.commitment))) {
      return { attempts: attempt, before: first, after: v, landed: true };
    }
    const otherHead = others.find((oh) => opens(o.chain, o.link, oh, v.st.commitment));
    if (!otherHead) {
      const why = 'the link neither opens nor heads the commitment with any known other head (pass --other-head, or read status)';
      if (attempt === 0) throw new Error(`${why}: nothing sent`);
      return { attempts: attempt, before: first, after: v, landed: false, stopped: [why] };
    }
    const plan = o.plan(v, otherHead);
    if (!plan.ok) {
      if (attempt === 0) throw new Error(`the plan refuses: ${plan.reasons.join('; ')}`);
      return {
        attempts: attempt, before: first, after: v, landed: false,
        stopped: [...plan.reasons, `the link is public since the failed attempt: whoever lands it now gets "${plan.step}"; land it yourself with intent "any" if that is acceptable`],
      };
    }
    try {
      const sent = await send(ctx.conn, [o.ix(o.payer.publicKey, otherHead)], [o.payer], `${o.what} (word ${v.st.word} -> ${plan.next})`, o.log);
      return { sent, attempts: attempt + 1, before: first, after: await readView(ctx), landed: true };
    } catch (e) {
      console.error(`attempt ${attempt + 1}: ${(e as Error).message.split('\n')[0]}; the link may be public now: re-reading and re-sending at once`);
    }
  }
  return { attempts: tries, before: first, after: await readView(ctx), landed: false, stopped: [`${tries} attempts failed`] };
}

/** after a landed call from a chain file: the counter follows the link now at the head */
export function saveUsed(path: string | undefined, file: ChainFile | undefined, index: number | null) {
  if (!path || !file || index === null) return;
  file.used = usedAfter(file, index);
  writeFileSync(path, JSON.stringify(file));
}
