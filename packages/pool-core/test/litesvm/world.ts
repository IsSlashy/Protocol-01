/**
 * A value pool on litesvm with the real programs, driven through pool-core's own
 * code: the operator opens era 0 and tree 0 (chain/admin.ts), the crank flushes
 * and checkpoints, depositors send real wire transactions, and our relayer and
 * mirror run as createService over the local RPC (test/litesvm/shim.ts).
 */
import { AddressLookupTableProgram, Connection, Keypair, PublicKey, Transaction, type TransactionInstruction } from '@solana/web3.js';
import { Bridge, setUpgradeAuthority, startShim, type BridgeIx, type Shim } from './shim.js';
import { createOwned, cptableBytes, headTree, launchParams, NFT_BYTES, QUEUE_BYTES, queueState, treesOf, vpCheckpoint, vpFlush, vpInitEra, vpOpenTree } from '../../src/chain/admin.js';
import { pdas, poolLookupAddresses, vpDeposit, vpDepositEnvelope, VERIFIER_V2, ZK_SHIELDED } from '../../src/chain/ix.js';
import { readU64le } from '../../src/felt.js';
import { initOperatorBuffer } from '../../src/chain/operator.js';
import { BUFFER_BYTES } from '../../src/constants.js';
import { readPoolAccounts } from '../../src/relayer/chainView.js';
import { createService, PER_FLOW_BUFFER_RENT, type Service } from '../../src/relayer/service.js';
import { connectionPoolChain } from '../../src/chain/poolChain.js';
import type { PoolChain } from '../../src/wallet/types.js';

export const ERA = 0n;
export const E = 750;
export const ROWS = 64;
export const SLOT0 = 10_000;

export function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required (the litesvm suite never skips)`);
  return v;
}

export const toBridge = (ixs: TransactionInstruction[]): BridgeIx[] => ixs.map((ix) => ({
  p: ix.programId.toBase58(), a: ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable] as [string, boolean, boolean]), d: Buffer.from(ix.data).toString('base64'),
}));

export interface World {
  shim: Shim; bridge: Bridge; relayerLog: string[]; conn: Connection; operator: Keypair; relayerKey: Keypair; svc: Service;
  slot: number; unix: number;
  must(ixs: TransactionInstruction[], what: string, payer?: Keypair): Promise<{ cu: number; logs: string[] }>;
  /** a real wire transaction signed by `signers` (first = fee payer), sent through the RPC */
  sendWire(ixs: TransactionInstruction[], signers: Keypair[]): Promise<string>;
  warp(slots: number): Promise<void>;
  crank(): Promise<number>;
  checkpoint(): Promise<void>;
  /** x: the 32-byte digest (4 u64 LE limbs) the wallet hands over */
  /** D75: `prepaid` is the credit beyond the door the envelope deposit names, F (vp_deposit_envelope) or 3F (prepaid) */
  depositAs(who: Keypair, door: bigint, x: Uint8Array, expectedEnvelopeFee?: bigint, prepaid?: bigint): Promise<string>;
  chain(): PoolChain;
  close(): Promise<void>;
  /** WP10c: the relayer key's operator buffers */
  operatorBuffers: PublicKey[];
  /** WP10c: another relayer process on the same key, buffers and table (a restarted worker) */
  newService(over?: Partial<Parameters<typeof createService>[0]>): Service;
}

/** o.alt: the pool's address lookup table exists and the relayer uses it (claims need it: v0 pool transactions).
 * o.claims: the claims switch on in the era's parameters, and the Ed25519 precompile stand-in (P01_CPI_CALLER_SO, a
 * no-op program; the shim checks every Ed25519 instruction on the host first). */
export async function startWorld(o: { alt?: boolean; claims?: boolean; operatorBuffers?: number; svc?: Partial<Parameters<typeof createService>[0]>; depositFeeBps?: bigint; delay?: bigint; fixedEnvelopes?: boolean; tvl?: bigint; initialParams?: bigint[] } = {}): Promise<World> {
  const bridge = new Bridge(need('P01_LITESVM_BRIDGE'));
  await bridge.call('add_program', { program: ZK_SHIELDED.toBase58(), path: need('P01_ZK_SO') });
  await bridge.call('add_program', { program: VERIFIER_V2.toBase58(), path: need('P01_VERIFIER_V2_SO') });
  if (o.claims) await bridge.call('add_program', { program: 'Ed25519SigVerify111111111111111111111111111', path: need('P01_CPI_CALLER_SO') });
  const shim = await startShim(bridge);
  const conn = new Connection(shim.url, { commitment: 'confirmed', wsEndpoint: shim.wsUrl });
  const operator = Keypair.generate();
  const relayerKey = Keypair.generate();
  await bridge.call('airdrop', { to: operator.publicKey.toBase58(), lamports: 1_000_000_000_000 });
  await bridge.call('airdrop', { to: relayerKey.publicKey.toBase58(), lamports: 100_000_000_000 });
  // S1/N1 (2026-11-30): era 0 opens only under the program's upgrade authority; the operator holds it here
  await setUpgradeAuthority(bridge, ZK_SHIELDED, operator.publicKey);
  const rent = async (n: number) => (await bridge.call<{ lamports: number }>('rent', { len: n })).lamports;

  const wd: World = {
    shim, bridge, relayerLog: [], conn, operator, relayerKey, svc: null as unknown as Service, operatorBuffers: [], newService: null as unknown as World['newService'], slot: SLOT0, unix: Math.floor(Date.now() / 1000),
    async must(ixs, what, payer = operator) {
      const r = await shim.exec(payer.publicKey.toBase58(), toBridge(ixs));
      if (!r.ok) throw new Error(`${what} failed: ${r.err}\n${r.logs.slice(-8).join('\n')}`);
      return { cu: r.cu, logs: r.logs };
    },
    async sendWire(ixs, signers) {
      const { blockhash } = await conn.getLatestBlockhash();
      const tx = new Transaction({ feePayer: signers[0].publicKey, recentBlockhash: blockhash }).add(...ixs);
      tx.sign(...signers);
      const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
      const st = (await conn.getSignatureStatus(sig)).value;
      if (!st || st.err) throw new Error(`tx ${sig} failed: ${JSON.stringify(st?.err)}\n${shim.landed.at(-1)?.logs.slice(-8).join('\n')}`);
      return sig;
    },
    async warp(slots) {
      wd.slot += slots; wd.unix += Math.round((slots * 400) / 1000);
      await bridge.call('clock_set', { slot: wd.slot, unix: wd.unix });
    },
    async crank() {
      let n = 0;
      for (;;) {
        const cfg = (await bridge.get(pdas.config(ERA)))!.data;
        const qk = new PublicKey(cfg.slice(760, 792));
        const q = queueState((await bridge.get(qk))!.data);
        if (q.head === q.tail) return n;
        await wd.must(vpFlush(operator.publicKey, ERA, qk, headTree(q, treesOf(cfg).current)), 'vp_flush');
        n++;
      }
    },
    async checkpoint() {
      await wd.crank();
      await wd.warp(E);
      const cfg = (await bridge.get(pdas.config(ERA)))!.data;
      await wd.must(vpCheckpoint(operator.publicKey, ERA, new PublicKey(cfg.slice(792, 824)), treesOf(cfg).current, new PublicKey(cfg.slice(760, 792))), 'vp_checkpoint');
    },
    async depositAs(who, door, x, expectedEnvelopeFee, prepaid) {
      const pa = await readPoolAccounts(conn, ERA);
      const limbs = [0, 1, 2, 3].map((i) => readU64le(x, 8 * i));
      const ixs = expectedEnvelopeFee === undefined
        ? vpDeposit(who.publicKey, pa, door, limbs)
        : vpDepositEnvelope(who.publicKey, pa, door, expectedEnvelopeFee, limbs, prepaid);
      return wd.sendWire(ixs, [who]);
    },
    chain() {
      // S1/N1: the operator is this pool's config authority (the client table names the devnet one)
      const base = connectionPoolChain(conn, ERA, { authority: operator.publicKey });
      return { ...base, clock: async () => ({ slot: BigInt(wd.slot), unixTs: wd.unix }) };
    },
    async close() { await shim.close(); },
  };
  await bridge.call('clock_set', { slot: wd.slot, unix: wd.unix });

  // era 0: queue and checkpoint table, then vp_init_era, then tree 0 with its nullifier tree
  const q = Keypair.generate(); const c = Keypair.generate(); const n0 = Keypair.generate();
  await wd.must([createOwned(operator.publicKey, q.publicKey, QUEUE_BYTES, await rent(QUEUE_BYTES)), createOwned(operator.publicKey, c.publicKey, cptableBytes(ROWS), await rent(cptableBytes(ROWS)))], 'create queue and checkpoint table');
  // run2 relayer (D9): o.depositFeeBps sets the era's deposit fee (devnet runs at 100 bps, ops-2 2.1), so a deposit
  // pays the treasury in a third system CPI as it does there; 0 by default, as before. o.delay: P_DELAY in seconds
  // (task 4: a config change applied within a test; the launch value, 14 days, by default)
  const params = o.initialParams ?? launchParams({
    E: BigInt(E),
    ...(o.claims ? { claims: 1n } : {}),
    ...(o.delay !== undefined ? { delay: o.delay } : {}),
    ...(o.fixedEnvelopes ? { fixedEnvelopes: true } : {}),
    ...(o.tvl !== undefined ? { tvl: o.tvl } : {}),
  });
  await wd.must([vpInitEra(operator.publicKey, ERA, params, new Uint8Array(32).fill(0x5a), ROWS, q.publicKey, c.publicKey, undefined, o.depositFeeBps ?? 0n)], 'vp_init_era');
  await wd.must([createOwned(operator.publicKey, n0.publicKey, NFT_BYTES, await rent(NFT_BYTES))], 'create nullifier tree 0');
  await wd.must([vpOpenTree(operator.publicKey, ERA, 0, n0.publicKey)], 'vp_open_tree 0');
  await wd.checkpoint();

  // WP10c: the relayer's operator buffers (2, as on devnet), made once by the relayer key; the pool transaction of a
  // flow on them names the lease record and two reservations, so it goes as a v0 transaction through the table
  const nOp = o.operatorBuffers ?? 2;
  const operatorBuffers: PublicKey[] = [];
  for (let i = 0; i < nOp; i++) {
    const b = Keypair.generate();
    await wd.must(initOperatorBuffer(relayerKey.publicKey, b.publicKey, await rent(BUFFER_BYTES)), 'init_operator_buffer', operator);
    operatorBuffers.push(b.publicKey);
  }
  wd.operatorBuffers = operatorBuffers;
  let altAddress: PublicKey | undefined;
  if (o.alt ?? nOp > 0) {
    // the lookup table account as the ALT program stores it: 56-byte meta (type 1, never deactivated, authority set), then the addresses
    const pa = await readPoolAccounts(conn, ERA);
    // only tree 0 is open here: a nullifier tree not yet opened takes a placeholder slot (it stays a static key)
    const addrs = poolLookupAddresses({ ...pa, nfTree: (g: number) => { try { return pa.nfTree(g); } catch { return PublicKey.default; } } });
    const data = new Uint8Array(56 + 32 * addrs.length);
    const dv = new DataView(data.buffer);
    dv.setUint32(0, 1, true);
    dv.setBigUint64(4, 0xffff_ffff_ffff_ffffn, true);
    data[21] = 1;
    data.set(operator.publicKey.toBytes(), 22);
    addrs.forEach((a, i) => data.set(a.toBytes(), 56 + 32 * i));
    altAddress = Keypair.generate().publicKey;
    await bridge.call('set_account', { key: altAddress.toBase58(), lamports: await rent(data.length), data: Buffer.from(data).toString('base64'), owner: AddressLookupTableProgram.programId.toBase58() });
  }
  // the litesvm clock moves only when the test warps it: the relayer must not age its cached view by wall time
  // (it did, and under load refused valid statements as 'stale', gate integrate r1); a newer statement still
  // triggers its refresh (refreshForNewer)
  const base = { rpcUrls: [shim.url], signer: relayerKey, era: ERA, firstSlot: SLOT0, epochSlots: E, bufferRentLamports: PER_FLOW_BUFFER_RENT, altAddress, slotMs: Number.POSITIVE_INFINITY, operatorBuffers, ...o.svc, log: (l: string) => { wd.relayerLog.push(l); if (process.env.P01_LITESVM_VERBOSE) console.log(`[relayer] ${l}`); } };
  wd.newService = (over = {}) => createService({ ...base, ...over });
  wd.svc = createService(base);
  return wd;
}
