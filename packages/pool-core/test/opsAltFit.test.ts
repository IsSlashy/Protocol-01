/**
 * ops-2026-11-03 (plan review 2.16, the ALT freeze): the pool transaction is the only one the relayer sends through
 * the lookup table (relayer/runner.ts sendV0: the claim always, every vp_vjs when P01_V2_ALT is set). This measures
 * its wire size against the 1,232-byte packet for every account shape a flow can give it, with the table as
 * scripts/bench/wp10/init.mts builds it (poolLookupAddresses: 17 addresses), and with the addresses a frozen table
 * could lack. It answers what a freeze costs and how many receipts the pool transaction can name.
 */
import { describe, expect, it } from 'vitest';
import { AddressLookupTableAccount, Keypair, PublicKey, TransactionMessage, VersionedTransaction, type TransactionInstruction } from '@solana/web3.js';
import { ed25519Ix, pdas, poolLookupAddresses, receiptsOf, vpVjs, TREASURY_AUTHORITY, type PoolAccounts } from '../src/chain/ix.js';
import { reservationPda } from '../src/chain/operator.js';
import { LEGACY_MAX_WIRE_BYTES } from '../src/relayer/runner.js';

const key = () => Keypair.generate().publicKey;
const nf = (b: number) => new Uint8Array(32).fill(b);

function pool(cur: number): { pa: PoolAccounts; nfTrees: Map<number, PublicKey> } {
  const nfTrees = new Map<number, PublicKey>();
  for (let g = 0; g < 8; g++) nfTrees.set(g, key());
  const pa: PoolAccounts = { era: 0n, queue: key(), cptable: key(), currentTree: cur, nfTree: (g) => nfTrees.get(g)! };
  return { pa, nfTrees };
}

/** the table init.mts makes at tree `atTree`, with the nullifier trees it knew then (unknown ones are PublicKey.default) */
function table(pa: PoolAccounts, atTree: number, nfKnown: Set<number>): AddressLookupTableAccount {
  const addresses = poolLookupAddresses({ ...pa, currentTree: atTree, nfTree: (g) => (nfKnown.has(g) ? pa.nfTree(g) : PublicKey.default) });
  return new AddressLookupTableAccount({ key: key(), state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses } });
}

function wire(ixs: TransactionInstruction[], payer: PublicKey, alt: AddressLookupTableAccount): { bytes: number; statics: number; lookups: number } {
  const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: '11111111111111111111111111111111', instructions: ixs }).compileToV0Message([alt]);
  const tx = new VersionedTransaction(msg);
  const lookups = msg.addressTableLookups.reduce((n, l) => n + l.writableIndexes.length + l.readonlyIndexes.length, 0);
  return { bytes: tx.serialize().length, statics: msg.staticAccountKeys.length, lookups };
}

interface Shape { name: string; exit: boolean; claim: boolean; leased: boolean; treasury: boolean; g: number; receipts?: number }
const SHAPES: Shape[] = [
  { name: 'payment, operator buffer', exit: false, claim: false, leased: true, treasury: false, g: 0 },
  { name: 'exit, operator buffer', exit: true, claim: false, leased: true, treasury: false, g: 0 },
  { name: 'claim, operator buffer', exit: true, claim: true, leased: true, treasury: false, g: 0 },
  { name: 'payment, per-flow buffer', exit: false, claim: false, leased: false, treasury: false, g: 0 },
  { name: 'claim, operator buffer, treasury share on', exit: true, claim: true, leased: true, treasury: true, g: 0 },
];

function poolTx(s: Shape, pa: PoolAccounts, submitter: PublicKey, receipts = 11): TransactionInstruction[] {
  const buffer = key();
  const rc = receipts === 11 ? receiptsOf(buffer, s.leased ? 7n : undefined) : Array.from({ length: receipts }, () => key());
  // vpVjs checks for 11 receipts; a longer list (the ext4 lane's larger proof) is built by hand with the same order
  const ixs = vpVjs({
    submitter, pa: { ...pa, treasuryShare: s.treasury ? 1n : 0n }, g: s.g, recipient: s.exit ? key() : submitter, buffer, rentTo: submitter,
    receipts: rc.slice(0, 11), leaseRecord: s.leased ? key() : undefined, reservations: [reservationPda(0n, nf(1)), reservationPda(0n, nf(2))],
  });
  if (receipts > 11) {
    const vjs = ixs[1];
    const at = 18 + 11;
    vjs.keys.splice(at, 0, ...rc.slice(11).map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })));
  }
  return s.claim ? [ixs[0], ed25519Ix(new Uint8Array(32).fill(3), new Uint8Array(64).fill(4), new Uint8Array(32).fill(5)), ixs[1]] : ixs;
}

describe('the pool transaction through the lookup table', () => {
  const submitter = key();
  const { pa } = pool(0);
  const full = table(pa, 0, new Set([0, 1, 2, 3]));

  it('every flow shape fits the 1,232-byte packet with the table complete; the sizes and the room left', () => {
    const rows: string[] = [];
    for (const s of SHAPES) {
      const w = wire(poolTx(s, pa, submitter), submitter, full);
      rows.push(`${s.name}: ${w.bytes} bytes, ${w.statics} static keys, ${w.lookups} from the table, room ${LEGACY_MAX_WIRE_BYTES - w.bytes}`);
      expect(w.bytes).toBeLessThanOrEqual(LEGACY_MAX_WIRE_BYTES);
    }
    console.log(`[alt] complete table\n  ${rows.join('\n  ')}`);
  });

  it('every pool-transaction account that is the same for every flow is in the table; what is not is per flow', () => {
    const inTable = new Set(full.state.addresses.map((a) => a.toBase58()));
    const ixs = poolTx(SHAPES[2], pa, submitter);
    const names: string[] = [];
    for (const k of ixs[2].keys) if (!inTable.has(k.pubkey.toBase58())) names.push(k.pubkey.toBase58());
    // per flow: submitter, stage PDA, recipient, buffer, rentTo (= submitter), 11 receipts, lease record, 2 reservations
    expect(new Set(names).size).toBe(1 + 1 + 1 + 1 + 11 + 1 + 2);
    // every static pool account is in the table
    for (const a of [pdas.config(0n), pdas.vault(0n), pdas.pot(0n), pdas.acc(0n), pa.queue, pa.cptable, pdas.consumer(), pdas.tree(0n, 0), pdas.tree(0n, 1), pa.nfTree(0)]) {
      expect(inTable.has(a.toBase58())).toBe(true);
    }
  });

  it('a table frozen at launch (tree 0, only nullifier tree 0 known) costs 31 bytes per missing address (a 32-byte static key instead of a 1-byte table index), and still fits through tree 3', () => {
    const frozen = table(pa, 0, new Set([0]));
    const rows: string[] = [];
    for (const cur of [0, 1, 2, 3, 4]) {
      const p2 = { ...pa, currentTree: cur };
      for (const g of [cur, Math.max(0, cur - 1)]) {
        const s = { ...SHAPES[4], g };
        const wf = wire(poolTx(s, p2, submitter), submitter, frozen);
        const wc = wire(poolTx(s, p2, submitter), submitter, table(pa, 0, new Set([0, 1, 2, 3])));
        rows.push(`current tree ${cur}, input tree ${g}: frozen at launch ${wf.bytes} bytes, with nullifier trees 1-3 pre-listed ${wc.bytes}`);
        if (cur <= 3) expect(wc.bytes).toBeLessThanOrEqual(LEGACY_MAX_WIRE_BYTES);
        // nullifier tree `cur` (unknown to the frozen table when cur >= 1) is the one address the two tables differ on
        if (cur >= 1 && cur <= 3 && g === cur) expect(wf.bytes - wc.bytes).toBe(31);
      }
    }
    console.log(`[alt] the claim with the treasury share on (the largest shape)\n  ${rows.join('\n  ')}`);
  });

  it('how many receipts the largest pool transaction can name (the ext4 lane grows N_RCPT): each one is 32 bytes and 1 index', () => {
    let n = 11;
    while (wire(poolTx(SHAPES[4], pa, submitter, n + 1), submitter, full).bytes <= LEGACY_MAX_WIRE_BYTES) n++;
    const at11 = wire(poolTx(SHAPES[4], pa, submitter, 11), submitter, full).bytes;
    const at12 = wire(poolTx(SHAPES[4], pa, submitter, 12), submitter, full).bytes;
    console.log(`[alt] the largest shape: ${at11} bytes at 11 receipts, +${at12 - at11} per receipt, at most ${n} receipts in 1,232 bytes`);
    expect(at12 - at11).toBe(33);
    expect(n).toBeGreaterThanOrEqual(11);
  });

  it('two more fixed addresses before the freeze (the relayer stage PDA, the treasury authority) save 31 bytes each and leave room for more receipts', () => {
    const extra = [pdas.stage(submitter), TREASURY_AUTHORITY];
    const ext = new AddressLookupTableAccount({ key: key(), state: { ...full.state, addresses: [...full.state.addresses, ...extra] } });
    const base = wire(poolTx(SHAPES[4], pa, submitter), submitter, full).bytes;
    const now = wire(poolTx(SHAPES[4], pa, submitter), submitter, ext).bytes;
    expect(base - now).toBe(2 * 31);
    let n = 11;
    while (wire(poolTx(SHAPES[4], pa, submitter, n + 1), submitter, ext).bytes <= LEGACY_MAX_WIRE_BYTES) n++;
    console.log(`[alt] with the stage PDA and the treasury authority in the table: the largest shape ${now} bytes at 11 receipts (was ${base}), at most ${n} receipts`);
    expect(n).toBeGreaterThanOrEqual(16);
  });
});
