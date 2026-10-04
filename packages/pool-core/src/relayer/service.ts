/**
 * Our relayer and our mirror as one Node service (D-V17: one operator at
 * launch), wired from configuration: the fan-out endpoint list (each
 * provider's terms of service are an open item), the relayer key (loaded by
 * the caller, never logged), the era and the epoch origin. The service keeps
 * no record that joins an IP, or its hash, to a submission (principal goal (c)).
 */
import { Connection, PublicKey, type Keypair } from '@solana/web3.js';
import { NoteHashes } from '../hashes.js';
import { loadV2WasmInline } from '../prover/inlineWasm.js';
import { PROFILE_V48 } from '../constants.js';
import { platformCsprng } from '../rng.js';
import { MemoryStore, type KeyValueStore } from '../vault.js';
import { PoolReplica } from '../sync.js';
import { NfModel, nfValue } from '../chain/nft.js';
import { pdas, ZK_SHIELDED } from '../chain/ix.js';
import { readU64le } from '../felt.js';
import { createMirror, type Mirror } from '../mirror/index.js';
import { connectionMirrorRpc, memoryRecordStore, rpcEpochSource } from '../mirror/rpcSource.js';
import { createRelayer, type Relayer } from './index.js';
import { createChainRunner } from './runner.js';
import { connectionRpc, newMeter, type RateMeter } from './rpc.js';
import { parseConfig, readPoolAccounts, readRelayerView } from './chainView.js';

export interface ServiceConfig {
  rpcUrls: readonly string[];
  signer: Keypair;
  era: bigint;
  firstSlot: number;
  epochSlots: number;
  bufferRentLamports: number;
  store?: KeyValueStore;
  log?: (line: string) => void;
}

export interface Service { relayer: Relayer; mirror: Mirror; submitter: Uint8Array; meter: RateMeter }

/** Nullifier model of tree g, replayed from the landed VJS in landing order. */
export function nfModelOf(replica: PoolReplica, g: number): NfModel {
  const m = new NfModel();
  for (const ev of replica.events) if (ev.kind === 'vjs' && ev.log.g === g) m.insertPair(nfValue(ev.log.nf1), nfValue(ev.log.nf2));
  return m;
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
  const inFlight = new Map<string, { vOut: bigint; fee: bigint }>();

  async function catchUp() { await replica.pull(mirror); }
  async function cfgRead() {
    const a = await conn.getAccountInfo(pdas.config(c.era), 'confirmed');
    if (!a) throw new Error('v2 config missing');
    return parseConfig(new Uint8Array(a.data));
  }

  const runner = createChainRunner({
    rpcs, signer: c.signer, bufferRentLamports: c.bufferRentLamports,
    digest: (s) => w.vjs_digest(s.proof, s.statement, ZK_SHIELDED.toBytes(), submitter, PROFILE_V48),
    nfModel: async (g) => { await catchUp(); return nfModelOf(replica, g); },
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
        const st = { vOut: readU64le(sub.statement, 8 * 21), fee: readU64le(sub.statement, 8 * 22) };
        inFlight.set(id, st);
        try { return await runner.runFlow(sub, opts); } finally { inFlight.delete(id); }
      },
    },
    view: async () => {
      await catchUp();
      const nfs = new Set(replica.nullifiers);
      for (const k of inFlight.keys()) nfs.add(k);
      return readRelayerView(conn, { era: c.era, pool: pdas.config(c.era), nullifiers: () => nfs, inFlight: () => [...inFlight.values()], stageSlots: 10n, marginSlots: 20n, canOpenNextTree: false });
    },
    verifyProof: (s) => w.vjs_verify(s.proof, s.statement, ZK_SHIELDED.toBytes(), submitter, PROFILE_V48),
    rng: platformCsprng, epochSlots: BigInt(c.epochSlots), store: c.store ?? new MemoryStore(), log: c.log,
  });
  return { relayer, mirror, submitter, meter };
}
