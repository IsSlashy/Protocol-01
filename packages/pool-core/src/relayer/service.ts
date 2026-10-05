/**
 * Our relayer and our mirror as one Node service (D-V17: one operator at
 * launch), wired from configuration: the fan-out endpoint list (each
 * provider's terms of service are an open item), the relayer key (loaded by
 * the caller, never logged), the era and the epoch origin. The service keeps
 * no record that joins an IP, or its hash, to a submission (principal goal (c)).
 */
import { Connection, PublicKey, type AddressLookupTableAccount, type Keypair } from '@solana/web3.js';
import { claimSigOk } from './claimSig';
import { NoteHashes } from '../hashes';
import { loadV2WasmInline } from '../prover/inlineWasm';
import { BUFFER_BYTES, PROFILE_V48 } from '../constants';
import { platformCsprng } from '../rng';
import { MemoryStore, type KeyValueStore } from '../vault';
import { PoolReplica } from '../sync';
import { NfModel, nfValue } from '../chain/nft';
import { pdas, ZK_SHIELDED } from '../chain/ix';
import { readU64le } from '../felt';
import { poolLogsOf, type PoolLog } from '../chain/logs';
import { NFT_BYTES } from '../chain/admin';
import { createMirror, type Mirror } from '../mirror/index';
import { connectionMirrorRpc, memoryRecordStore, rpcEpochSource } from '../mirror/rpcSource';
import { createRelayer, type AbuseConfig, type Relayer } from './index';
import { createChainRunner } from './runner';
import { connectionRpc, newMeter, type RateMeter } from './rpc';
import { parseConfig, readPoolAccounts, readRelayerView } from './chainView';

export interface ServiceConfig {
  rpcUrls: readonly string[];
  signer: Keypair;
  era: bigint;
  firstSlot: number;
  epochSlots: number;
  bufferRentLamports: number;
  store?: KeyValueStore;
  log?: (line: string) => void;
  /** the pool's address lookup table (claims' v0 pool transactions); claims are refused without it */
  altAddress?: PublicKey;
  /** abuse guards (founder point 10), parameters of the operator */
  abuse?: Partial<AbuseConfig>;
  /** wall-clock milliseconds per chain slot the relayer ages its cached view by (default 400); a local
   *  chain whose clock moves only when the test warps it passes Infinity (no aging) */
  slotMs?: number;
  /** how often the service releases the discreet submissions whose slot has come (relayer.tick), in ms; 0 = never
   * (default 2,000). WP10 devnet finding: nothing called tick, so a discreet send was stored and never sent. */
  tickMs?: number;
}

export interface Service { relayer: Relayer; mirror: Mirror; submitter: Uint8Array; meter: RateMeter; stop: () => void }

/** Nullifier model of tree g, replayed from the landed VJS in landing order. */
export function nfModelOf(replica: PoolReplica, g: number): NfModel {
  const m = new NfModel();
  for (const ev of replica.events) if (ev.kind === 'vjs' && ev.log.g === g) m.insertPair(nfValue(ev.log.nf1), nfValue(ev.log.nf2));
  return m;
}

type VjsLog = Extract<PoolLog, { kind: 'vjs' }>;
const hexOf = (b: Uint8Array) => Buffer.from(b).toString('hex');

/** Nullifier model of tree g: the replica's completed epochs, then the confirmed VJS tail landed after them (in the
 * open epoch, by anyone), applied in nullifier-index order while contiguous. Without the tail a witness built right
 * after another landing names a low leaf that changed (9123, WP10 devnet run-live-2c). */
export function nfModelWithTail(replica: PoolReplica, g: number, tail: readonly VjsLog[]): NfModel {
  const m = nfModelOf(replica, g);
  const extra = tail.filter((l) => l.g === g && !replica.nullifiers.has(hexOf(l.nf1))).sort((x, y) => (x.nfNextIndexBefore < y.nfNextIndexBefore ? -1 : 1));
  for (const l of extra) {
    if (l.nfNextIndexBefore !== BigInt(m.leaves.length)) break; // a hole: stop at the last contiguous root (still in the changelog)
    m.insertPair(nfValue(l.nf1), nfValue(l.nf2));
  }
  return m;
}

/** Rent of the per-flow buffer account (176,416 bytes): wp6 22:50, 1,245,171,840 with its 11 receipts minus 16,425,600. */
/** rent of a nullifier tree account (224,144 bytes) at 6,960 lamports per byte-year x 2 with its 128-byte header */
export const NFT_RENT = (NFT_BYTES + 128) * 6_960;
/** the tree state PDA rent and the two transactions' fees, kept above the nullifier tree rent */
export const OPEN_TREE_MARGIN = 20_000_000;

export const PER_FLOW_BUFFER_RENT = (BUFFER_BYTES + 128) * 6_960;

/** The relayer's nullifier view: every landed nullifier and both nullifiers of every flow in flight. */
export function nullifierView(landed: Iterable<string>, inFlight: ReadonlyMap<string, { nf2: string }>): Set<string> {
  const nfs = new Set(landed);
  for (const [nf1, f] of inFlight) { nfs.add(nf1); nfs.add(f.nf2); }
  return nfs;
}

/** The same view read live at check time: a cached relayer view must not keep the nullifiers of a flow that has
 * failed and left since (claim diagnosis F4, 2026-10-05: its retry was refused 'nullifier'). */
export function liveNullifiers(landed: ReadonlySet<string>, inFlight: ReadonlyMap<string, { nf2: string }>): Set<string> {
  const live = new Set<string>();
  live.has = (h: string) => {
    if (landed.has(h) || inFlight.has(h)) return true;
    for (const f of inFlight.values()) if (f.nf2 === h) return true;
    return false;
  };
  return live;
}

export function createService(c: ServiceConfig): Service {
  if (c.rpcUrls.length === 0) throw new Error('no RPC endpoint configured');
  const w = loadV2WasmInline();
  const meter = newMeter();
  const rpcs = c.rpcUrls.map((u, i) => connectionRpc(`endpoint-${i}`, u, () => meter));
  const conn: Connection = rpcs[0].connection;
  const records = memoryRecordStore();
  const mirror = createMirror(rpcEpochSource(connectionMirrorRpc(new Connection(c.rpcUrls[0], 'finalized')), { epochSlots: c.epochSlots, firstSlot: c.firstSlot, records, program: ZK_SHIELDED }));
  const replica = new PoolReplica(new NoteHashes(w));
  const submitter = c.signer.publicKey.toBytes();
  const inFlight = new Map<string, { vOut: bigint; fee: bigint; nf2: string }>();

  async function catchUp() { await replica.pull(mirror); }
  // the confirmed VJS logs after the replica's completed epochs, cached by signature
  const tailTx = new Map<string, { slot: number; vjs: VjsLog[] }>();
  async function vjsTail(): Promise<VjsLog[]> {
    const lo = c.firstSlot + Number(replica.nextEpoch) * c.epochSlots;
    for (const [k, v] of tailTx) if (v.slot < lo) tailTx.delete(k);
    const sigs: string[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await conn.getSignaturesForAddress(ZK_SHIELDED, { before, limit: 1_000 }, 'confirmed');
      if (page.length === 0) break;
      for (const it of page) if (!it.err && it.slot >= lo && !tailTx.has(it.signature)) sigs.push(it.signature);
      before = page[page.length - 1].signature;
      if (page[page.length - 1].slot < lo || page.length < 1_000) break;
    }
    for (const sig of sigs) {
      const t = await conn.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
      if (!t || t.meta?.err) continue;
      tailTx.set(sig, { slot: t.slot, vjs: poolLogsOf(t.meta?.logMessages ?? []).filter((l): l is VjsLog => l.kind === 'vjs') });
    }
    return [...tailTx.values()].flatMap((v) => v.vjs);
  }
  async function cfgRead() {
    const a = await conn.getAccountInfo(pdas.config(c.era), 'confirmed');
    if (!a) throw new Error('v2 config missing');
    return parseConfig(new Uint8Array(a.data));
  }

  const runner = createChainRunner({
    rpcs, signer: c.signer, bufferRentLamports: c.bufferRentLamports, nftRentLamports: NFT_RENT,
    digest: (s) => w.vjs_digest(s.proof, s.statement, ZK_SHIELDED.toBytes(), submitter, PROFILE_V48),
    alt: c.altAddress ? (() => { const a = c.altAddress!; let p: Promise<AddressLookupTableAccount | null> | null = null; return () => (p ??= conn.getAddressLookupTable(a).then((r) => r.value)); })() : undefined,
    nfModel: async (g) => { await catchUp(); return nfModelWithTail(replica, g, await vjsTail()); },
    async rowOf(tLo) {
      const cfg = await cfgRead();
      const t = await conn.getAccountInfo(new PublicKey(cfg.cptable), 'confirmed');
      if (!t) throw new Error('checkpoint table missing');
      const rows = readU64le(new Uint8Array(t.data), 16);
      const cp = replica.checkpoints.find((k) => k.slot === tLo);
      if (!cp) throw new Error('t_lo names no checkpoint the relayer knows');
      return (cp.number - 1n) % rows;
    },
    pa: () => readPoolAccounts(conn, c.era),
  });

  const relayer = createRelayer({
    endpoints: rpcs.map((r) => r.name),
    transport: {
      async runFlow(sub, opts) {
        records.put(sub.records); // the mirror serves them by hash; the wallet checks them against the landed log
        const id = Buffer.from(sub.statement.subarray(32, 64)).toString('hex');
        const st = { vOut: readU64le(sub.statement, 8 * 21), fee: readU64le(sub.statement, 8 * 22), nf2: Buffer.from(sub.statement.subarray(64, 96)).toString('hex') };
        inFlight.set(id, st);
        try { return await runner.runFlow(sub, opts); } finally { inFlight.delete(id); }
      },
      runMigration: (m) => runner.runMigration!(m),
      heldAt: async (pda) => BigInt(await conn.getBalance(pda, 'confirmed')),
      runSweep: (era, x) => runner.runSweep!(era, x),
    },
    view: async () => {
      await catchUp();
      const nfs = liveNullifiers(replica.nullifiers, inFlight);
      return readRelayerView(conn, { era: c.era, pool: pdas.config(c.era), nullifiers: () => nfs, inFlight: () => [...inFlight.values()], stageSlots: 10n, marginSlots: 20n, canOpenNextTree: (await conn.getBalance(c.signer.publicKey, 'confirmed')) >= NFT_RENT + OPEN_TREE_MARGIN });
    },
    verifyProof: (s) => w.vjs_verify(s.proof, s.statement, ZK_SHIELDED.toBytes(), submitter, PROFILE_V48),
    claimOk: (s) => (c.altAddress ? claimSigOk(s, (x) => w.vjs_digest(x.proof, x.statement, ZK_SHIELDED.toBytes(), submitter, PROFILE_V48)) : !s.claimSig && s.statement.subarray(8 * 28, 8 * 33).every((b) => b === 0)),
    rng: platformCsprng, epochSlots: BigInt(c.epochSlots), store: c.store ?? new MemoryStore(), log: c.log, relayerKey: c.signer.publicKey, abuse: c.abuse, slotMs: c.slotMs,
  });
  let ticking = false;
  const ticker = (c.tickMs ?? 2_000) > 0 ? setInterval(() => {
    if (ticking) return;
    ticking = true;
    void conn.getSlot('confirmed').then((slot) => relayer.tick(BigInt(slot))).catch((e) => c.log?.(`tick: ${(e as Error).message.slice(0, 120)}`)).finally(() => { ticking = false; });
  }, c.tickMs ?? 2_000) : null;
  (ticker as { unref?: () => void } | null)?.unref?.();
  return { relayer, mirror, submitter, meter, stop: () => { if (ticker) clearInterval(ticker); } };
}
