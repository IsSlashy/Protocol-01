/**
 * Audit 2026-12-04 (P-3), the client side: no zeroed program-owned account waits between two transactions. The
 * nullifier tree account is created and opened in one transaction (openTreeIxs, and the relayer's own opening of the
 * next tree), the queue and the checkpoint table are created and handed to vp_init_era in one (initEraIxs). On a
 * program built with the Anchor IDL instructions, the gap let anyone take the account's rent (IdlCreateBuffer then
 * IdlCloseAccount) and fail the opening.
 */
import { describe, expect, it } from 'vitest';
import { Keypair, SystemProgram, Transaction, type TransactionInstruction } from '@solana/web3.js';
import { cptableBytes, initEraIxs, launchParams, NFT_BYTES, openTreeIxs, QUEUE_BYTES } from '../src/chain/admin.js';
import { disc, pdas, ZK_SHIELDED } from '../src/chain/ix.js';
import { createChainRunner, type RpcLike } from '../src/relayer/runner.js';
import { NfModel } from '../src/chain/nft.js';
import { PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes, randomCanonicalLimbs } from '../src/rng.js';
import type { Submission } from '../src/relayer/submission.js';

const rent = (len: number) => (128 + len) * 6_960;
/** the legacy wire size of these instructions signed by `signers` (the first pays) */
function wire(ixs: TransactionInstruction[], signers: Keypair[]): number {
  const tx = new Transaction({ feePayer: signers[0].publicKey, blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 0 }).add(...ixs);
  tx.sign(...signers);
  return tx.serialize().length;
}
const isCreate = (ix: TransactionInstruction) => ix.programId.equals(SystemProgram.programId) && ix.data.readUInt32LE(0) === 0;
const named = (ix: TransactionInstruction, name: string) => ix.programId.equals(ZK_SHIELDED) && Buffer.from(ix.data.subarray(0, 8)).equals(Buffer.from(disc(name)));

describe('the pre-created accounts are created and initialised in one transaction', () => {
  it('openTreeIxs: the creation of the NFT_BYTES account, then vp_open_tree on it; one legacy transaction of two signatures', () => {
    const payer = Keypair.generate(); const nft = Keypair.generate();
    const ixs = openTreeIxs(payer.publicKey, 0n, 1, nft.publicKey, rent(NFT_BYTES));
    expect(ixs.length).toBe(2);
    expect(isCreate(ixs[0])).toBe(true);
    expect(ixs[0].keys.map((k) => k.pubkey.toBase58())).toEqual([payer.publicKey.toBase58(), nft.publicKey.toBase58()]);
    expect(named(ixs[1], 'vp_open_tree')).toBe(true);
    expect(ixs[1].keys[3].pubkey.equals(nft.publicKey)).toBe(true);
    const n = wire(ixs, [payer, nft]);
    expect(n).toBeLessThanOrEqual(1_232);
    console.log(`WIRE create + vp_open_tree: ${n} B legacy`);
  });
  it('initEraIxs: the queue and the checkpoint table created, then vp_init_era naming them; era 0 and a later era each fit one legacy transaction of three signatures', () => {
    const auth = Keypair.generate(); const q = Keypair.generate(); const c = Keypair.generate();
    for (const [era, prev] of [[0n, undefined], [1n, pdas.config(0n)]] as const) {
      const ixs = initEraIxs(auth.publicKey, era, launchParams({ E: 750n, fixedEnvelopes: true }), new Uint8Array(32).fill(0x5a), 64, q.publicKey, c.publicKey,
        { queue: rent(QUEUE_BYTES), cptable: rent(cptableBytes(64)) }, prev, 100n);
      expect(ixs.length).toBe(3);
      expect(isCreate(ixs[0]) && isCreate(ixs[1])).toBe(true);
      expect(ixs[0].keys[1].pubkey.equals(q.publicKey) && ixs[1].keys[1].pubkey.equals(c.publicKey)).toBe(true);
      // the two sizes vp_init_era requires (value_pool/ix.rs: the queue and a table of `rows` rows)
      expect(ixs[0].data.readBigUInt64LE(12)).toBe(BigInt(QUEUE_BYTES));
      expect(ixs[1].data.readBigUInt64LE(12)).toBe(BigInt(cptableBytes(64)));
      expect(named(ixs[2], 'vp_init_era')).toBe(true);
      expect(ixs[2].keys[5].pubkey.equals(q.publicKey) && ixs[2].keys[6].pubkey.equals(c.publicKey)).toBe(true);
      const n = wire(ixs, [auth, q, c]);
      expect(n, `era ${era}`).toBeLessThanOrEqual(1_232);
      console.log(`WIRE create x2 + vp_init_era (era ${era}): ${n} B legacy`);
    }
  });
  it('the relayer opens the next tree in one transaction: no creation of a tree account is ever sent alone', async () => {
    const sent: TransactionInstruction[][] = [];
    const rpc: RpcLike = {
      name: 'only', latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 }),
      sendRaw: async () => `s${sent.length}`, confirmed: async () => {},
    };
    const runner = createChainRunner({
      rpcs: [rpc], signer: Keypair.generate(), bufferRentLamports: 1_228_000_000, nftRentLamports: rent(NFT_BYTES), digest: () => new Uint8Array(32), rowOf: async () => 3n,
      nfModel: async () => new NfModel(),
      pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }),
      onSend: (_name, ixs) => sent.push(ixs),
    });
    const statement = randomCanonicalLimbs(platformCsprng, 40);
    statement.fill(0, 21 * 8, 22 * 8); // v_out = 0
    statement.fill(0, 28 * 8, 33 * 8); // not a claim
    const sub: Submission = { mode: 'immediate', kind: 'real', statement, proof: randomBytes(platformCsprng, PROOF_BYTES_V61), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], recipient: new Uint8Array(32) };
    await runner.runFlow(sub, { openNextTree: true, endpoints: [] });
    const withCreate = sent.filter((ixs) => ixs.some((ix) => isCreate(ix) && ix.data.readBigUInt64LE(12) === BigInt(NFT_BYTES)));
    expect(withCreate.length).toBe(1);
    expect(withCreate[0].some((ix) => named(ix, 'vp_open_tree'))).toBe(true);
    // and it is the flow's first transaction, before tx A
    expect(sent[0]).toBe(withCreate[0]);
  });
});
