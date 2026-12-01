/**
 * D12 (lane ext4-2, founder 2026-11-04 option c): the pool transaction names one aggregate receipt instead of the 20
 * receipts. Wire sizes of the payment and claim pool transactions, before (20 receipts) and after (the aggregate), as
 * legacy and as v0 through the pool's lookup table, and of the aggregation transaction itself. Claims and payments keep
 * one shape: both name the aggregate at the same place; a claim adds only the Ed25519 instruction.
 */
import { describe, expect, it } from 'vitest';
import {
  AddressLookupTableAccount, Keypair, PublicKey, Transaction, TransactionMessage, VersionedTransaction, type AccountMeta, type TransactionInstruction,
} from '@solana/web3.js';
import { aggregateOf, aggregateReceipts, ed25519Ix, pdas, poolLookupAddresses, receiptsOf, VERIFIER_V2, vpVjs, type PoolAccounts } from '../src/chain/ix.js';

const BH = '11111111111111111111111111111111';
const k = () => Keypair.generate().publicKey;

describe('D12 wire sizes: the pool transaction names the aggregate', () => {
  const relayer = k();
  const nfts = Array.from({ length: 8 }, () => k());
  const pa: PoolAccounts = { era: 0n, queue: k(), cptable: k(), nfTree: (g) => nfts[g], currentTree: 0 };
  const paNext: PoolAccounts = { ...pa, currentTree: 1 };
  const alt = new AddressLookupTableAccount({ key: k(), state: { deactivationSlot: BigInt('18446744073709551615'), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: relayer, addresses: poolLookupAddresses(pa) } });
  const ed = ed25519Ix(new Uint8Array(32).fill(1), new Uint8Array(64).fill(2), new Uint8Array(32).fill(3));
  const buffer = k();
  const reservations = [k(), k()];

  /** vp_vjs as it was before D12: the 20 receipts where the aggregate is now */
  const withReceipts = (ix: TransactionInstruction, nonce?: bigint): TransactionInstruction => {
    const keys: AccountMeta[] = [...ix.keys];
    keys.splice(18, 1, ...receiptsOf(buffer, nonce).map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })));
    return { ...ix, keys } as TransactionInstruction;
  };
  const legacy = (ixs: TransactionInstruction[]) => {
    try { return new Transaction({ feePayer: relayer, blockhash: BH, lastValidBlockHeight: 0 }).add(...ixs).serialize({ requireAllSignatures: false, verifySignatures: false }).length; } catch { return Infinity; }
  };
  const v0 = (ixs: TransactionInstruction[]) => {
    try {
      const msg = new TransactionMessage({ payerKey: relayer, recentBlockhash: BH, instructions: ixs }).compileToV0Message([alt]);
      return { bytes: new VersionedTransaction(msg).serialize().length, statics: msg.staticAccountKeys.length };
    } catch { return { bytes: Infinity, statics: -1 }; }
  };

  it('payments and claims, per-flow and operator buffers, note in the current tree and in the next one', () => {
    const rows: string[] = [];
    for (const [label, lease] of [['per-flow', undefined], ['operator', { record: pdas.lease(buffer), nonce: 7n }]] as const) {
      for (const [tree, p] of [['current tree', pa], ['older tree', paNext]] as const) {
        const [cu, vjs] = vpVjs({ submitter: relayer, pa: p, g: 0, recipient: relayer, buffer, rentTo: relayer, aggregate: aggregateOf(buffer, lease?.nonce), leaseRecord: lease?.record, reservations });
        expect(vjs.keys[18].pubkey.equals(aggregateOf(buffer, lease?.nonce))).toBe(true);
        const old = withReceipts(vjs, lease?.nonce);
        for (const [kind, before, after] of [['payment', [cu, old], [cu, vjs]], ['claim', [cu, ed, old], [cu, ed, vjs]]] as const) {
          const b = { legacy: legacy([...before]), v0: v0([...before]) };
          const a = { legacy: legacy([...after]), v0: v0([...after]) };
          rows.push(`${kind} ${label} ${tree}: legacy ${b.legacy} -> ${a.legacy} B; v0 ${b.v0.bytes} (${b.v0.statics} static keys) -> ${a.v0.bytes} (${a.v0.statics} static keys) B`);
          // after D12 every shape fits the 1,232-byte packet through the lookup table
          expect(a.v0.bytes).toBeLessThanOrEqual(1_232);
          // the aggregate takes the receipts' place: 19 keys fewer
          if (Number.isFinite(b.v0.bytes)) expect(b.v0.bytes - a.v0.bytes).toBe(19 * 32 + 19);
        }
      }
    }
    for (const r of rows) console.log(`WIRE D12 ${r}`);
  });

  it('the aggregation transaction fits a legacy transaction, per-flow and leased', () => {
    const pf = legacy([aggregateReceipts(relayer, buffer)]);
    const ls = legacy([aggregateReceipts(relayer, buffer, { record: pdas.lease(buffer), nonce: 7n })]);
    console.log(`WIRE D12 aggregate_receipts legacy: per-flow ${pf} B, leased ${ls} B`);
    expect(pf).toBeLessThanOrEqual(1_232);
    expect(ls).toBeLessThanOrEqual(1_232);
    // the leased aggregate is bound to the nonce: another nonce, another address. The aggregate is a PDA of the configured
    // verifier (VERIFIER_V2: EPxd3h... on the envelope line since 23901909, DpqfT... on master), never a literal id here.
    expect(aggregateOf(buffer, 7n).equals(aggregateOf(buffer, 8n))).toBe(false);
    expect(aggregateOf(buffer).equals(aggregateOf(buffer, 0n))).toBe(false);
    expect(aggregateOf(buffer).equals(PublicKey.findProgramAddressSync([new TextEncoder().encode('p01v2-agg'), buffer.toBytes()], VERIFIER_V2)[0])).toBe(true);
  });
});
