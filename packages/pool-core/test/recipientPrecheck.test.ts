/**
 * Audit 2026-12-04 (R-2): a payout whose public recipient the pool transaction would fail on is refused by the
 * precheck, before the flow's first transaction. The program side (value_pool/ix.rs step 6): an account it owns, or
 * one of the eleven pool accounts it names, is VpError::Recipient. The runtime side: a credit to a reserved key or the
 * invoked program (never write-locked), to an executable account, or one that leaves the account under its rent-exempt
 * minimum fails the transaction at the end.
 */
import { describe, expect, it } from 'vitest';
import {
  AddressLookupTableProgram, BPF_LOADER_DEPRECATED_PROGRAM_ID, BPF_LOADER_PROGRAM_ID, ComputeBudgetProgram, Ed25519Program, Keypair, PublicKey,
  Secp256k1Program, StakeProgram, SystemProgram, SYSVAR_CLOCK_PUBKEY, SYSVAR_EPOCH_SCHEDULE_PUBKEY, SYSVAR_INSTRUCTIONS_PUBKEY,
  SYSVAR_RECENT_BLOCKHASHES_PUBKEY, SYSVAR_RENT_PUBKEY, SYSVAR_REWARDS_PUBKEY, SYSVAR_SLOT_HASHES_PUBKEY, SYSVAR_SLOT_HISTORY_PUBKEY,
  SYSVAR_STAKE_HISTORY_PUBKEY, VoteProgram,
} from '@solana/web3.js';
import { RESERVED_KEYS, recipientRefused, rentExempt, type RecipientView } from '../src/relayer/precheck.js';
import { parseConfig, vjsRefusedRecipients } from '../src/relayer/chainView.js';
import { pdas, vpVjs, ZK_SHIELDED } from '../src/chain/ix.js';
import { createChainRunner, type RpcLike } from '../src/relayer/runner.js';
import { computeExt, encodeStatement, type Statement } from '../src/vjs.js';
import { F, PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import type { Submission } from '../src/relayer/submission.js';

const rb = (n: number) => randomBytes(platformCsprng, n);
const PROGRAM = ZK_SHIELDED.toBase58();
const ERA = 3n;
const SUBMITTER = Keypair.generate().publicKey;
const QUEUE = Keypair.generate().publicKey;
const CPTABLE = Keypair.generate().publicKey;
const NFT = Keypair.generate().publicKey;
const CUR = 5;

/** a config with the fields vjsRefusedRecipients reads (wp8-interface v2 offsets, relayer/chainView.ts parseConfig) */
function configBytes(): Uint8Array {
  const b = new Uint8Array(900);
  b.set(new TextEncoder().encode('P1V2CFG'), 0);
  new DataView(b.buffer).setBigUint64(8, ERA, true);
  new DataView(b.buffer).setBigUint64(664, BigInt(CUR), true);
  b.set(QUEUE.toBytes(), 760);
  b.set(CPTABLE.toBytes(), 792);
  return b;
}
/** the tree state of tree g, naming its nullifier tree at bytes 24 to 56 (readPoolAccounts) */
function treeBytes(): Uint8Array { const t = new Uint8Array(1200); t.set(NFT.toBytes(), 24); return t; }
const poolKeys = (g: number) => vjsRefusedRecipients(ERA, parseConfig(configBytes()), treeBytes(), g, SUBMITTER);
const wallet = (lamports: bigint) => ({ owner: SystemProgram.programId.toBase58(), executable: false, lamports, dataLen: 0 });
const viewOf = (key: PublicKey | string, account: RecipientView['account'], g = 4): RecipientView =>
  ({ key: typeof key === 'string' ? key : key.toBase58(), account, poolKeys: poolKeys(g), program: PROGRAM });
const V = 1_600_000n;

describe('vjsRefusedRecipients names exactly the accounts vp_vjs step 6 compares the recipient with', () => {
  for (const g of [CUR, CUR - 1]) {
    it(`statement tree ${g} (current tree ${CUR}): accounts 1 to 11 of the relayer's own vp_vjs (config to stage)`, () => {
      const [, ix] = vpVjs({
        submitter: SUBMITTER, g, recipient: Keypair.generate().publicKey, buffer: Keypair.generate().publicKey, rentTo: SUBMITTER, aggregate: Keypair.generate().publicKey,
        pa: { era: ERA, queue: QUEUE, cptable: CPTABLE, nfTree: () => NFT, currentTree: CUR },
      });
      // ix.rs: rem = the accounts after the signer; IX_CONFIG 0 .. IX_STAGE 10, then IX_RECIP 11
      const named = ix.keys.slice(1, 12).map((k) => k.pubkey.toBase58());
      expect(new Set(poolKeys(g))).toEqual(new Set(named));
    });
  }
  it('without the tree state, the nullifier tree is left out (the precheck refuses the statement as "tree")', () => {
    expect(vjsRefusedRecipients(ERA, parseConfig(configBytes()), null, 4, SUBMITTER)).not.toContain(NFT.toBase58());
  });
});

describe('recipientRefused', () => {
  it('a system wallet, a new account at or above the rent-exempt minimum, a token-like account: served', () => {
    expect(recipientRefused(viewOf(Keypair.generate().publicKey, wallet(0n)), V)).toBe(false);
    expect(recipientRefused(viewOf(Keypair.generate().publicKey, wallet(5_000_000n)), V)).toBe(false);
    expect(recipientRefused(viewOf(Keypair.generate().publicKey, null), V)).toBe(false);
    expect(recipientRefused(viewOf(Keypair.generate().publicKey, null), rentExempt(0))).toBe(false);
    const tokenAccount = { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', executable: false, lamports: rentExempt(165), dataLen: 165 };
    expect(recipientRefused(viewOf(Keypair.generate().publicKey, tokenAccount), V)).toBe(false);
  });
  it('the vault (R-2\'s attack) and each pool account vp_vjs names, existing or not', () => {
    expect(recipientRefused(viewOf(pdas.vault(ERA), { owner: PROGRAM, executable: false, lamports: 10n ** 12n, dataLen: 0 }), V)).toBe(true);
    for (const k of poolKeys(4)) expect(recipientRefused(viewOf(k, null), V), k).toBe(true);
    expect(recipientRefused(viewOf(pdas.stage(SUBMITTER), null), V)).toBe(true);
    expect(recipientRefused(viewOf(pdas.tree(ERA, CUR + 1), null), V)).toBe(true);
  });
  it('any account the program owns, the program itself', () => {
    expect(recipientRefused(viewOf(Keypair.generate().publicKey, { owner: PROGRAM, executable: false, lamports: 10_000_000n, dataLen: 64 }), V)).toBe(true);
    expect(recipientRefused(viewOf(ZK_SHIELDED, null), V)).toBe(true);
  });
  it('the sysvar variant: a sysvar or a builtin by key, and by owner or executable flag when it exists', () => {
    expect(recipientRefused(viewOf(SYSVAR_RENT_PUBKEY, { owner: 'Sysvar1111111111111111111111111111111111111', executable: false, lamports: 1_009_200n, dataLen: 17 }), V)).toBe(true);
    expect(recipientRefused(viewOf(SYSVAR_INSTRUCTIONS_PUBKEY, null), V)).toBe(true);
    expect(recipientRefused(viewOf(SystemProgram.programId, null), V)).toBe(true);
    // a sysvar or builtin added later than this list is still caught by its owner or its executable flag
    expect(recipientRefused(viewOf(Keypair.generate().publicKey, { owner: 'Sysvar1111111111111111111111111111111111111', executable: false, lamports: 10n ** 9n, dataLen: 8 }), V)).toBe(true);
    expect(recipientRefused(viewOf(Keypair.generate().publicKey, { owner: 'NativeLoader1111111111111111111111111111111', executable: true, lamports: 1n, dataLen: 0 }), V)).toBe(true);
    expect(recipientRefused(viewOf(Keypair.generate().publicKey, { owner: 'BPFLoaderUpgradeab1e11111111111111111111111', executable: true, lamports: 10n ** 9n, dataLen: 36 }), V)).toBe(true);
  });
  it('rent: a new account credited under the minimum, an old rent-paying account that stays under it; one the credit lifts is served', () => {
    expect(recipientRefused(viewOf(Keypair.generate().publicKey, null), rentExempt(0) - 1n)).toBe(true);
    const big = rentExempt(10_000);
    expect(recipientRefused(viewOf(Keypair.generate().publicKey, { owner: SystemProgram.programId.toBase58(), executable: false, lamports: 1n, dataLen: 10_000 }), V)).toBe(true);
    expect(recipientRefused(viewOf(Keypair.generate().publicKey, { owner: SystemProgram.programId.toBase58(), executable: false, lamports: big - V, dataLen: 10_000 }), V)).toBe(false);
  });
  it('every reserved key is a valid key, and the list holds every builtin and sysvar web3.js names', () => {
    for (const k of RESERVED_KEYS) expect(new PublicKey(k).toBase58()).toBe(k);
    const known = [
      AddressLookupTableProgram.programId, BPF_LOADER_DEPRECATED_PROGRAM_ID, BPF_LOADER_PROGRAM_ID, ComputeBudgetProgram.programId, Ed25519Program.programId,
      Secp256k1Program.programId, StakeProgram.programId, SystemProgram.programId, VoteProgram.programId, SYSVAR_CLOCK_PUBKEY, SYSVAR_EPOCH_SCHEDULE_PUBKEY,
      SYSVAR_INSTRUCTIONS_PUBKEY, SYSVAR_RECENT_BLOCKHASHES_PUBKEY, SYSVAR_RENT_PUBKEY, SYSVAR_REWARDS_PUBKEY, SYSVAR_SLOT_HASHES_PUBKEY,
      SYSVAR_SLOT_HISTORY_PUBKEY, SYSVAR_STAKE_HISTORY_PUBKEY,
    ];
    for (const k of known) expect(RESERVED_KEYS.has(k.toBase58()), k.toBase58()).toBe(true);
  });
});

describe('the runner hands the payout recipient to the precheck and sends nothing on a refusal', () => {
  function sub(vOut: bigint, recipient: Uint8Array): Submission {
    const records: [Uint8Array, Uint8Array] = [rb(RECORD_BYTES), rb(RECORD_BYTES)];
    const st: Statement = {
      root: rb(32), nf1: rb(32), nf2: rb(32), cm1: rb(32), cm2: rb(32), a: 0n, vOut, fee: F, cNote: 10_000_000_000n, bDep: 10n, bExit: 10n,
      tLo: 1_000n, tHi: 2_500n, pk: new Uint8Array(40), ext: new Uint8Array(32), vMin: 2_250_000n, g: 0n, era: 0n,
    };
    st.ext = computeExt(new Uint8Array(32), recipient, records[0], records[1], st.era, st.g);
    return { mode: 'immediate', kind: 'real', statement: encodeStatement(st), proof: rb(PROOF_BYTES_V61), records, recipient };
  }
  function runner(asked: (PublicKey | undefined)[], sent: Uint8Array[]) {
    const rpc: RpcLike = {
      name: 'only', latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 }),
      sendRaw: async (w) => { sent.push(w); return `s${sent.length}`; }, confirmed: async () => {},
    };
    return createChainRunner({
      rpcs: [rpc], signer: Keypair.generate(), bufferRentLamports: 0, digest: () => new Uint8Array(32), rowOf: async () => 0n,
      nfModel: async () => { throw new Error('not reached'); },
      pa: async () => ({ era: 0n, queue: QUEUE, cptable: CPTABLE, nfTree: () => NFT, currentTree: 0 }),
      precheck: async (_st, recipient) => { asked.push(recipient); return recipient?.equals(pdas.vault(0n)) ? 'recipient' : 'window'; },
    });
  }
  it('v_out > 0 to the vault: the precheck gets the vault and refuses, no transaction is sent', async () => {
    const asked: (PublicKey | undefined)[] = []; const sent: Uint8Array[] = [];
    await expect(runner(asked, sent).runFlow(sub(1_600_000n, pdas.vault(0n).toBytes()), { openNextTree: false, endpoints: [] })).rejects.toThrow('precheck: recipient');
    expect(asked.map((k) => k?.toBase58())).toEqual([pdas.vault(0n).toBase58()]);
    expect(sent).toEqual([]);
  });
  it('v_out = 0 (an internal payment): no recipient is handed over', async () => {
    const asked: (PublicKey | undefined)[] = []; const sent: Uint8Array[] = [];
    await expect(runner(asked, sent).runFlow(sub(0n, new Uint8Array(32)), { openNextTree: false, endpoints: [] })).rejects.toThrow('precheck: window');
    expect(asked).toEqual([undefined]);
    expect(sent).toEqual([]);
  });
});
