// Ported on 2026-11-30 from the trial branch codex/devnet-enveloppes-20261129 (3f9db78c, packages/pool-core/test/claim.test.ts):
// imports point at the envelope runtime, or at the shared ../../src modules it imports itself.
/**
 * Address-bound claims (okind 1, SD 4.5; founder 2026-10-04 point 1), real proofs:
 * the payer's creation, the payee's claim before t_exp with PK = pk_B and pk_B's
 * Ed25519 signature over the statement digest, the payer's refund from t_exp;
 * the negative cases are outside the relation or refused by the relayer.
 */
import { describe, expect, it } from 'vitest';
import { createPrivateKey, sign as edSign } from 'node:crypto';
import { AddressLookupTableAccount, Keypair, PublicKey, Transaction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { buildClaimCreation, buildClaimRefund, buildClaimSpend, claimMessage, claimNoteFromLink, decodeClaimLink, encodeClaimLink, refundNote, type ClaimLink } from '../src/claim';
import { encodeStatement, pkFromLimbs, pkLimbs, planVjs } from '../src/vjs';
import { freshNoteSecrets } from '../src/notes';
import { LocalTree } from '../src/hashes';
import { DEFAULT_POOL_PARAMS as P, PROFILE_V61 } from '../src/constants';
import { platformCsprng } from '../../src/rng';
import { claimSigOk, ed25519Verify } from '../../src/relayer/claimSig';
import { preUploadChecks, type RelayerPoolView, type Submission } from '../src/relayer/index';
import { aggregateOf, ed25519Ix, ED25519_PROGRAM, poolLookupAddresses, vpVjs } from '../src/chain/ix';
import { toHex } from '../../src/felt';
import { builder, h, makeTree, makeWallet, rootCtx, w, tick } from './fixture';

const SOL = 1_000_000_000n;
const keyOf = (k: Keypair) => createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(k.secretKey.subarray(0, 32))]), format: 'der', type: 'pkcs8' });
const signWith = (k: Keypair, m: Uint8Array) => new Uint8Array(edSign(null, m, keyOf(k)));

describe('claims (okind 1) with real proofs', () => {
  it('create, claim before t_exp with pk_B signing the digest, refund from t_exp; the wrong time, key or signature is refused', async () => {
    const payer = makeWallet();
    const { tree, notes } = makeTree(payer, [SOL]);
    const pCtx = builder(payer);
    const bob = Keypair.generate();
    const pkB = bob.publicKey.toBytes();
    const betaRef = freshNoteSecrets(platformCsprng).beta;
    const { psi, r } = freshNoteSecrets(platformCsprng);
    const tExp = 10_000n;
    const amount = 300_000_000n;
    // a claim note below V_min is refused by the planner (C9)
    expect(() => planVjs(notes, { kind: 'claim', pkB, tExp, betaRef, psi, r, amount: P.V_min - 1n }, P, 'small')).toThrow(/V_min/);
    const cr = await buildClaimCreation(pCtx, notes, { pkB, tExp, amount, betaRef, psi, r }, rootCtx(tree), 'claim-create');
    const cpub = encodeStatement(cr.statement);
    await tick();
    const cproof = w.vjs_prove(cr.witness, cpub, pCtx.deployment, pCtx.submitter, PROFILE_V61);
    expect(w.vjs_verify(cproof, cpub, pCtx.deployment, pCtx.submitter, PROFILE_V61)).toBe(true);
    expect(cr.statement.pk.every((b) => b === 0)).toBe(true);

    // the link (off chain), then the claim note lands as output 0
    // WP10e: the link carries the one-time key itself (here bob's seed); its public key is pk_B
    const link: ClaimLink = { v: amount, psi, r, oRef: h.owner(payer.nk, 0n, betaRef), tExp, pkB, key: bob.secretKey.slice(0, 32), cm: cr.statement.cm1, rho: cr.statement.nf1 };
    const back = decodeClaimLink(encodeClaimLink(link));
    expect(toHex(back.cm)).toBe(toHex(link.cm));
    expect(toHex(back.pkB)).toBe(toHex(pkB));
    const t2 = new LocalTree(h);
    for (let i = 0; i < tree.size; i++) t2.append(tree.leafAt(i)!);
    const idx = t2.append(cr.statement.cm1);
    t2.append(cr.statement.cm2);
    const at = { idx, g: 0n, era: 0n };
    const before = { ...rootCtx(t2), tLo: 3_000n, tHi: 4_500n };
    const after = { ...rootCtx(t2), tLo: 10_000n, tHi: 11_500n };

    // the payee claims into its own Styx note: PK = pk_B, signed digest
    const bobWallet = makeWallet();
    const bCtx = builder(bobWallet);
    const cl = await buildClaimSpend(bCtx, claimNoteFromLink(back, at), before, 'claim');
    expect(toHex(cl.statement.pk)).toBe(toHex(pkLimbs(pkB)));
    expect(toHex(pkFromLimbs(cl.statement.pk)!)).toBe(toHex(pkB));
    const pub = encodeStatement(cl.statement);
    await tick();
    const proof = w.vjs_prove(cl.witness, pub, bCtx.deployment, bCtx.submitter, PROFILE_V61);
    expect(w.vjs_verify(proof, pub, bCtx.deployment, bCtx.submitter, PROFILE_V61)).toBe(true);
    const digest = claimMessage(w, proof, pub, bCtx.deployment, bCtx.submitter);
    const sig = signWith(bob, digest);
    expect(ed25519Verify(pkB, digest, sig)).toBe(true);

    // the relayer: a claim uploads only with pk_B's signature over this digest
    const sub: Submission = { mode: 'immediate', kind: 'real', statement: pub, proof, records: cl.records, recipient: cl.recipient, claimSig: sig };
    const dig = (s: Submission) => claimMessage(w, s.proof, s.statement, bCtx.deployment, bCtx.submitter);
    expect(claimSigOk(sub, dig)).toBe(true);
    expect(claimSigOk({ ...sub, claimSig: undefined }, dig)).toBe(false);
    expect(claimSigOk({ ...sub, claimSig: signWith(Keypair.generate(), digest) }, dig)).toBe(false);
    expect(claimSigOk({ ...sub, claimSig: signWith(bob, new Uint8Array(32).fill(1)) }, dig)).toBe(false);
    const view: RelayerPoolView = {
      era: 0n, nullifiers: new Set(), epoch: { payouts: 0n, fees: 0n, L_out: 100n * SOL, L_fee: SOL }, inFlight: [], queueFree: 64, currentTreeRoom: 1_000,
      nextTreeOpen: false, canOpenNextTree: true, slot: 3_100n, stageSlots: 10n, marginSlots: 20n, pool: bCtx.pool,
    };
    expect(preUploadChecks({ ...sub, claimSig: undefined }, view, () => true, (s) => claimSigOk(s, dig)).failures).toContain('claim-sig');
    // without a claim checker the relayer refuses every claim
    expect(preUploadChecks(sub, view, () => true).failures).toContain('claim-sig');
    expect(preUploadChecks(sub, view, () => true, (s) => claimSigOk(s, dig)).failures).not.toContain('claim-sig');

    // the pool transaction: the Ed25519 instruction carries key, signature and digest in itself; v0 through the lookup table fits 1,232 bytes
    const edIx = ed25519Ix(pkB, sig, digest);
    const d = new Uint8Array(edIx.data);
    const u = (o: number) => d[o] | (d[o + 1] << 8);
    expect([d[0], u(2), u(4), u(6), u(8), u(10), u(12), u(14)]).toEqual([1, 48, 0xffff, 16, 0xffff, 112, 32, 0xffff]);
    expect(edIx.programId.equals(ED25519_PROGRAM)).toBe(true);
    const relayerKey = Keypair.generate().publicKey;
    const pa = { era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: (g: number) => PublicKey.findProgramAddressSync([Uint8Array.of(g)], ED25519_PROGRAM)[0], currentTree: 0 };
    const buffer = Keypair.generate().publicKey;
    const [cu, vjsIx] = vpVjs({ submitter: relayerKey, pa, g: 0, recipient: relayerKey, buffer, rentTo: relayerKey, aggregate: aggregateOf(buffer) });
    const alt = new AddressLookupTableAccount({ key: Keypair.generate().publicKey, state: { deactivationSlot: BigInt('18446744073709551615'), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: relayerKey, addresses: poolLookupAddresses(pa) } });
    const msg = new TransactionMessage({ payerKey: relayerKey, recentBlockhash: '11111111111111111111111111111111', instructions: [cu, edIx, vjsIx] }).compileToV0Message([alt]);
    const wire = new VersionedTransaction(msg).serialize().length;
    console.log(`WIRE claim pool tx (v0, lookup table): ${wire} B`);
    expect(wire).toBeLessThanOrEqual(1_232);
    // as a legacy transaction: before D12 (20 receipts) it fit only when the note's tree was the current one and a
    // spend from an older tree did not (why the lookup table); with the one aggregate (D12, lane ext4-2) both fit. The
    // runner still sends every claim as v0 through the table: dropping the table is a founder question, not taken here
    const legacyBytes = (ixs: import('@solana/web3.js').TransactionInstruction[]) => {
      try { return new Transaction({ feePayer: relayerKey, blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 0 }).add(...ixs).serialize({ requireAllSignatures: false, verifySignatures: false }).length; } catch { return Infinity; }
    };
    const [, vjsOld] = vpVjs({ submitter: relayerKey, pa: { ...pa, currentTree: 1 }, g: 0, recipient: relayerKey, buffer, rentTo: relayerKey, aggregate: aggregateOf(buffer) });
    const lSame = legacyBytes([cu, edIx, vjsIx]);
    const lOld = legacyBytes([cu, edIx, vjsOld]);
    console.log(`WIRE claim pool tx as legacy: ${lSame} B (note in the current tree), ${lOld === Infinity ? 'above 1,232 B (does not serialize)' : `${lOld} B`} (note in an older tree)`);
    expect(lSame).toBeLessThanOrEqual(1_232);
    expect(lOld).toBeLessThanOrEqual(1_232);
    const altOld = new AddressLookupTableAccount({ key: alt.key, state: { ...alt.state, addresses: poolLookupAddresses({ ...pa, currentTree: 0 }) } });
    const wOld = new VersionedTransaction(new TransactionMessage({ payerKey: relayerKey, recentBlockhash: '11111111111111111111111111111111', instructions: [cu, edIx, vjsOld] }).compileToV0Message([altOld])).serialize().length;
    console.log(`WIRE claim pool tx (v0, lookup table), note in an older tree: ${wOld} B`);
    expect(wOld).toBeLessThanOrEqual(1_232);

    // negatives: the claim at or after t_exp, and a PK that is not the note's key, are outside the relation
    await expect(buildClaimSpend(bCtx, claimNoteFromLink(back, at), after, 'late')).rejects.toThrow(/relation/);
    const forged = { ...cl.statement, pk: pkLimbs(Keypair.generate().publicKey.toBytes()) };
    expect(w.vjs_check(cl.witness, encodeStatement(forged))).not.toBe('');
    // the payer cannot refund before t_exp; from t_exp it can, with PK zero (no signature)
    await expect(buildClaimRefund(pCtx, refundNote(link, betaRef, at), before, 'refund-early')).rejects.toThrow(/relation/);
    const rf = await buildClaimRefund(pCtx, refundNote(link, betaRef, at), after, 'refund');
    expect(rf.statement.pk.every((b) => b === 0)).toBe(true);
    const rpub = encodeStatement(rf.statement);
    await tick();
    const rproof = w.vjs_prove(rf.witness, rpub, pCtx.deployment, pCtx.submitter, PROFILE_V61);
    expect(w.vjs_verify(rproof, rpub, pCtx.deployment, pCtx.submitter, PROFILE_V61)).toBe(true);
    // claim and refund spend the same note: one nullifier, only one can land
    expect(toHex(rf.statement.nf1)).toBe(toHex(cl.statement.nf1));
    // someone holding the link but not beta_ref cannot refund: its spend is the claim branch, which needs t_hi < t_exp
    await expect(buildClaimRefund(builder(makeWallet()), refundNote(link, freshNoteSecrets(platformCsprng).beta, at), after, 'thief')).rejects.toThrow(/relation/);
  }, 900_000);
});
