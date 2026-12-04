/** migrate_v1 (founder 2026-10-04 point 4): the instruction for the 0.1, 1 and 10 SOL pools, the request encoding, the relayer checks. */
import { describe, expect, it } from 'vitest';
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, Transaction, TransactionInstruction } from '@solana/web3.js';
import { disc, migrationPda, pdas, v1Pdas, vpMigrateV1, ZK_SHIELDED } from '../src/chain/ix.js';
import { checkMigration, decodeMigration, encodeMigration, type MigrationRequest } from '../src/migrate.js';
import { u64le } from '../src/felt.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { fakeV1Prover, V1_POOLS } from './v1fake.js';

const relayer = Keypair.generate().publicKey;
const pa = { era: 2n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 3 };
const SOLS = (d: bigint) => (Number(d) / 1e9).toString();

async function request(lamports: bigint, era = 2n): Promise<MigrationRequest> {
  const x = randomBytes(platformCsprng, 32);
  const pr = await fakeV1Prover(() => [{ id: 'n', lamports }]).proveToRecipient('n', migrationPda(era, x), relayer);
  return {
    pool: pr.pool, c7Buffer: pr.c7Buffer, uploads: pr.uploads,
    args: { nullifier: pr.nullifier, merkleRoot: pr.merkleRoot, subtreeRoot: pr.subtreeRoot, siblings: pr.siblings, directions: pr.directions, era, x },
  };
}

describe('vp_migrate_v1 for each v1 native pool', () => {
  for (const d of [100_000_000n, 1_000_000_000n, 10_000_000_000n]) {
    it(`${SOLS(d)} SOL pool: 18 accounts in the WP8 order, the arguments in borsh, recipient = PDA(era, X)`, async () => {
      const m = await request(d);
      const [cu, ix] = vpMigrateV1(relayer, m.pool, m.c7Buffer, pa, m.args);
      expect(cu.programId.toBase58()).toBe('ComputeBudget111111111111111111111111111111');
      expect(ix.programId.equals(ZK_SHIELDED)).toBe(true);
      const k = ix.keys;
      expect(k.length).toBe(18);
      const mig = migrationPda(2n, m.args.x);
      const v1 = V1_POOLS.get(d)!;
      const want: [PublicKey, boolean, boolean][] = [
        [relayer, true, true], [v1.pool, false, true], [v1.tree, false, false], [v1Pdas.nullifierRecord(v1.pool, m.args.nullifier), false, true],
        [m.c7Buffer, false, false], [SystemProgram.programId, false, false], [ZK_SHIELDED, false, false], [ZK_SHIELDED, false, false], [ZK_SHIELDED, false, false],
        [v1Pdas.feeEscrow(v1.pool), false, true], [mig, false, true], [pdas.config(2n), false, true], [pdas.vault(2n), false, true], [pdas.pot(2n), false, true],
        [pa.queue, false, true], [pdas.tree(2n, 3), false, true], [pdas.tree(2n, 4), false, true], [SYSVAR_INSTRUCTIONS_PUBKEY, false, false],
      ];
      want.forEach(([pk, sg, wr], i) => {
        expect(k[i].pubkey.equals(pk), `account ${i}`).toBe(true);
        expect([k[i].isSigner, k[i].isWritable], `account ${i}`).toEqual([sg, wr]);
      });
      const data = new Uint8Array(ix.data);
      expect(Buffer.from(data.subarray(0, 8)).equals(Buffer.from(disc('vp_migrate_v1')))).toBe(true);
      // nullifier, root, subtree root, Vec<u64> of 4, Vec<u8> of 4, recipient, era, X
      expect(data.length).toBe(8 + 32 + 32 + 8 + 4 + 32 + 4 + 4 + 32 + 8 + 32);
      const ro = 8 + 32 + 32 + 8 + 36 + 8;
      expect(Buffer.from(data.subarray(ro, ro + 32)).equals(Buffer.from(mig.toBytes()))).toBe(true);
      expect(Buffer.from(data.subarray(data.length - 40, data.length - 32)).equals(Buffer.from(u64le(2n)))).toBe(true);
      const t = new Transaction({ feePayer: relayer, blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 0 }).add(cu, ix);
      const wire = t.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
      expect(wire).toBeLessThanOrEqual(1_232);
      console.log(`WIRE vp_migrate_v1 ${SOLS(d)} SOL: ${wire} B legacy`);
    });
  }
});

describe('migration request and the relayer checks', () => {
  it('WP10 devnet finding (liveDevnetMigrateV1): a real C7 upload batch (1,000-byte legacy chunks of the proof, its resizes, init and finalize, about 100 transactions) decodes; past the bound it is refused', async () => {
    const m = await request(100_000_000n);
    const one = m.uploads[0];
    const big = { ...m, uploads: Array.from({ length: 110 }, () => one) };
    expect(decodeMigration(encodeMigration(big)).uploads.length).toBe(110);
    expect(() => decodeMigration(encodeMigration({ ...m, uploads: Array.from({ length: 161 }, () => one) }))).toThrow(/migration request/);
  });
  it('encodes and decodes losslessly', async () => {
    const m = await request(1_000_000_000n);
    const back = decodeMigration(encodeMigration(m));
    expect(Buffer.from(encodeMigration(back)).equals(Buffer.from(encodeMigration(m)))).toBe(true);
  });
  it('accepts the three pools; refuses another denomination, another era, a foreign program or signer in an upload, a nullifier in flight', async () => {
    for (const d of [100_000_000n, 1_000_000_000n, 10_000_000_000n]) expect(checkMigration(await request(d), relayer, 2n, new Set())).toEqual([]);
    expect(checkMigration(await request(500_000_000n), relayer, 2n, new Set())).toContain('denomination');
    expect(checkMigration(await request(1_000_000_000n, 1n), relayer, 2n, new Set())).toContain('era');
    const m = await request(1_000_000_000n);
    m.uploads[0].add(SystemProgram.transfer({ fromPubkey: relayer, toPubkey: Keypair.generate().publicKey, lamports: 1_000_000_000 }));
    expect(checkMigration(m, relayer, 2n, new Set())).toContain('upload-program');
    const m2 = await request(1_000_000_000n);
    m2.uploads[0].feePayer = Keypair.generate().publicKey;
    expect(checkMigration(m2, relayer, 2n, new Set())).toContain('upload-payer');
    const m3 = await request(1_000_000_000n);
    expect(checkMigration(m3, relayer, 2n, new Set([Buffer.from(m3.args.nullifier).toString('hex')]))).toContain('nullifier');
  });
  it('audit 2026-12-04 R-1: refuses an upload that sets a compute unit price, one that requests units with a fee, and one made of ComputeBudget instructions alone; the limit instruction the prover writes passes', async () => {
    // what the attack sent: no verifier instruction, a limit and a price, so the fee the relayer pays is the sender's choice
    const burn = await request(1_000_000_000n);
    burn.uploads = [new Transaction({ feePayer: relayer, blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 0 }).add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000_000_000n }),
    )];
    const fails = checkMigration(burn, relayer, 2n, new Set());
    expect(fails).toContain('upload-fee');
    expect(fails).toContain('upload-program');
    // a price beside a real verifier instruction is refused all the same
    const priced = await request(1_000_000_000n);
    priced.uploads[0].add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1n }));
    expect(checkMigration(priced, relayer, 2n, new Set())).toEqual(['upload-fee']);
    // the deprecated RequestUnits (tag 0) carries an additional fee
    const legacy = await request(1_000_000_000n);
    legacy.uploads[0].add(new TransactionInstruction({ programId: ComputeBudgetProgram.programId, keys: [], data: Buffer.from([0, 0x40, 0x0d, 0x03, 0x00, 0xff, 0xff, 0xff, 0xff]) }));
    expect(checkMigration(legacy, relayer, 2n, new Set())).toEqual(['upload-fee']);
    // a limit alone, with no verifier instruction, only spends the signature fee: refused
    const idle = await request(1_000_000_000n);
    idle.uploads.push(new Transaction({ feePayer: relayer, blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 0 }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 })));
    expect(checkMigration(idle, relayer, 2n, new Set())).toEqual(['upload-program']);
    // the round trip the relayer does (decode of the request body) keeps the refusal
    expect(checkMigration(decodeMigration(encodeMigration(priced)), relayer, 2n, new Set())).toEqual(['upload-fee']);
  });
});
