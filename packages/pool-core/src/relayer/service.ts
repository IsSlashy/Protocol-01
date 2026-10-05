/**
 * Our relayer and our mirror as one Node service (D-V17: one operator at
 * launch), wired from configuration: the fan-out endpoint list (each
 * provider's terms of service are an open item), the relayer key (loaded by
 * the caller, never logged), the era and the epoch origin. The service keeps
 * no record that joins an IP, or its hash, to a submission (principal goal (c)).
 */
import { Connection, PublicKey, Transaction, type AddressLookupTableAccount, type Keypair } from '@solana/web3.js';
import { claimSigOk } from './claimSig';
import { NoteHashes } from '../hashes';
import { loadV2WasmInline } from '../prover/inlineWasm';
import { BUFFER_BYTES, PROFILE_V48 } from '../constants';
import { platformCsprng } from '../rng';
import { MemoryStore, type KeyValueStore } from '../vault';
import { PoolReplica } from '../sync';
import { NfModel, nfValue } from '../chain/nft';
import { closePerFlow, pdas, VERIFIER_V2, ZK_SHIELDED } from '../chain/ix';
import { DEFAULT_ABUSE } from './guards';
export { budgetFromEnv } from './guards';
import { reapOrphans } from './reaper';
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
  /** WP10b: keep one per-flow buffer made ahead (a long-running relayer only; see ChainRunnerConfig.spareBuffer) */
  spareBuffer?: boolean;
  /** WP10b opt-in: chunk, stage and verify transactions wait for `processed` (ChainRunnerConfig.stageCommitment) */
  stageCommitment?: 'processed' | 'confirmed';
  /** WP10b bench hook: per-stage timing of each flow (ms) */
  onStage?: (stage: 'txA' | 'chunks' | 'verify' | 'pool', ms: number) => void;
  /**
   * One fixed budget for the relayer key (founder 2026-10-05 ~21:30). Always on: a flow starts only when the key's
   * worth covers it and every running flow above floorLamports (default 0), else it waits up to maxWaitMs (default
   * 60 s); below stopLossWorthLamports nothing starts. It is read from the chain (balance + every open per-flow buffer
   * of the key), so it holds across restarts and instances; off when unset here, ON by default at the operator entry
   * points (server/main.ts, apps/web lib/v2/service.ts) through budgetFromEnv: 16 SOL budget, 1 SOL lifetime loss.
   */
  budget?: { floorLamports?: bigint; stopLossWorthLamports?: bigint; maxWaitMs?: number };
  /** the orphan-buffer reaper: at start, then every reapEveryMs (default 300,000; 0 = off) */
  reapEveryMs?: number;
  /** a per-flow buffer younger than this is never reaped (default 3,000 slots: past the 1,500-slot window) */
  reapMinAgeSlots?: number;
}

export interface Service {
  relayer: Relayer; mirror: Mirror; submitter: Uint8Array; meter: RateMeter; stop: () => void;
  /** makes the spare buffer now (spareBuffer only) */
  warm: () => Promise<void>;
  /** closes the spare buffer, its rent back to the relayer key (call before a long-running relayer stops) */
  closeSpare: () => Promise<void>;
  /** one reaper pass now: closes the key's orphan per-flow buffers; the number closed and the lamports back */
  reap: () => Promise<{ closed: number; lamports: number }>;
}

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
/** the 11 per-flow receipts init_buffer creates, measured on devnet 2026-10-05 (WP10b b12-reaper-live: tx A took
 *  1,240,745,040 = buffer 1,228,746,240 + receipts 11,988,800 + two signature fees) */
export const PER_FLOW_RECEIPTS_RENT = 11_988_800;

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

  /** what one flow may need at most: buffer and receipts rent (it comes back) + the fees of every transaction */
  const perFlow = BigInt(c.bufferRentLamports + PER_FLOW_RECEIPTS_RENT) + (c.abuse?.flowCostLamports ?? DEFAULT_ABUSE.flowCostLamports);
  const runner = createChainRunner({
    rpcs, signer: c.signer, bufferRentLamports: c.bufferRentLamports, receiptsRentLamports: PER_FLOW_RECEIPTS_RENT, nftRentLamports: NFT_RENT,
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
    spareBuffer: c.spareBuffer, onStage: c.onStage, stageCommitment: c.stageCommitment,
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
    budget: {
      balance: async () => BigInt(await conn.getBalance(c.signer.publicKey, 'confirmed')),
      lockedRent: () => runner.lockedRent!(),
      // the stop-loss reads the chain: the key's balance and the rent of every open per-flow buffer of the key, held by
      // this instance, another one, or a killed one the reaper has not closed yet (all of it comes back to the key)
      chainWorth: async () => {
        const [bal, accs] = await Promise.all([
          conn.getBalance(c.signer.publicKey, 'confirmed'),
          conn.getProgramAccounts(VERIFIER_V2, {
            commitment: 'confirmed', dataSlice: { offset: 48, length: 1 },
            filters: [{ dataSize: BUFFER_BYTES }, { memcmp: { offset: 8, bytes: c.signer.publicKey.toBase58() } }],
          }),
        ]);
        return BigInt(bal) + accs.filter((a) => (a.account.data[0] & 2) === 0).reduce((s, a) => s + BigInt(a.account.lamports), 0n);
      },
      perFlowLamports: perFlow,
      // a spare buffer is made after each flow with no flow reserving it: keep one more flow's need free for it
      floorLamports: (c.budget?.floorLamports ?? 0n) + (c.spareBuffer ? perFlow : 0n),
      stopLossWorthLamports: c.budget?.stopLossWorthLamports,
      maxWaitMs: c.budget?.maxWaitMs,
    },
  });
  let ticking = false;
  const ticker = (c.tickMs ?? 2_000) > 0 ? setInterval(() => {
    if (ticking) return;
    ticking = true;
    void conn.getSlot('confirmed').then((slot) => relayer.tick(BigInt(slot))).catch((e) => c.log?.(`tick: ${(e as Error).message.slice(0, 120)}`)).finally(() => { ticking = false; });
  }, c.tickMs ?? 2_000) : null;
  (ticker as { unref?: () => void } | null)?.unref?.();

  // the orphan-buffer reaper: per-flow buffers of this key (authority at header offset 8, not protocol-owned)
  async function reap(): Promise<{ closed: number; lamports: number }> {
    const accs = await conn.getProgramAccounts(VERIFIER_V2, {
      commitment: 'confirmed', dataSlice: { offset: 0, length: 64 },
      filters: [{ dataSize: BUFFER_BYTES }, { memcmp: { offset: 8, bytes: c.signer.publicKey.toBase58() } }],
    });
    const perFlowBufs = accs.filter((a) => (a.account.data[48] & 2) === 0);
    // the book forgets what is no longer on chain (a pool transaction that landed while its confirmation failed)
    const onChain = new Set(perFlowBufs.map((a) => a.pubkey.toBase58()));
    runner.forget!([...runner.lockedBuffers!()].filter((k) => !onChain.has(k) && !runner.liveBuffers!().has(k)));
    const closedKeys: string[] = [];
    const r = await reapOrphans({
      listBuffers: async () => perFlowBufs.map((a) => ({ pubkey: a.pubkey, lamports: a.account.lamports })),
      createdSlot: async (b) => {
        const sigs = await conn.getSignaturesForAddress(b, { limit: 1_000 }, 'confirmed');
        return sigs.length ? sigs[sigs.length - 1].slot : null;
      },
      slot: () => conn.getSlot('confirmed'),
      close: async (b) => {
        const lt = await conn.getLatestBlockhash('confirmed');
        const tx = new Transaction({ feePayer: c.signer.publicKey, blockhash: lt.blockhash, lastValidBlockHeight: lt.lastValidBlockHeight }).add(closePerFlow(c.signer.publicKey, b));
        tx.sign(c.signer);
        const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
        const res = await conn.confirmTransaction({ signature: sig, ...lt }, 'confirmed');
        if (res.value.err) throw new Error(`close_per_flow: ${JSON.stringify(res.value.err)}`);
        closedKeys.push(b.toBase58());
        return sig;
      },
      live: () => runner.liveBuffers!(),
      minAgeSlots: c.reapMinAgeSlots ?? 3_000,
      log: c.log,
    });
    runner.forget!(closedKeys);
    return { closed: r.closed, lamports: r.lamports };
  }
  let reaping = false;
  const reapSafe = () => {
    if (reaping) return;
    reaping = true;
    void reap().catch((e) => c.log?.(`reaper: ${(e as Error).message.slice(0, 120)}`)).finally(() => { reaping = false; });
  };
  const reapEvery = c.reapEveryMs ?? 300_000;
  const reaper = reapEvery > 0 ? setInterval(reapSafe, reapEvery) : null;
  (reaper as { unref?: () => void } | null)?.unref?.();
  if (reapEvery > 0) reapSafe(); // a restarted relayer gives back what its previous run left open

  return {
    relayer, mirror, submitter, meter,
    stop: () => { if (ticker) clearInterval(ticker); if (reaper) clearInterval(reaper); },
    warm: () => runner.warm!(), closeSpare: () => runner.closeSpare!(), reap,
  };
}
