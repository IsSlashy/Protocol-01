/**
 * Address-bound claim notes (okind 1, SD 4.5; founder decision 2026-10-04
 * point 1: claims built now, with the switch on). The payer creates a note
 * owned by S_260(pk_B || o_ref || t_exp) and hands the payee its opening off
 * chain (a link); the payee spends it with the claim branch (rb 0): PK = pk_B
 * public, t_hi < t_exp, and an Ed25519 signature by pk_B over the statement
 * digest in the same pool transaction. The payer can take it back with the
 * refund branch (rb 1) from t_exp on. Anyone holding the link can compute the
 * claim note's nullifier and see when it is claimed or refunded (SD 4.5). Since WP10e pk_B is a one-time key the
 * payer's wallet draws and the link carries (a bearer link, see below).
 */
import { concat, toHex, u64le } from '../../src/felt';
import { base64url, fromBase64url, type OwnNote } from './notes';
import { buildAttempt, planVjs, type Attempt, type BuilderContext, type Payee, type RootContext } from './vjs';
import { PROFILE_V61 } from './constants';
import { ed25519 } from '@noble/curves/ed25519.js';

export interface ClaimTerms { pkB: Uint8Array; tExp: bigint; amount: bigint; betaRef: Uint8Array; psi: Uint8Array; r: Uint8Array }

/**
 * sdkv2-2026-10-17 (founder pick): a link payment can be claimed for 7 days past its maturity, then only the payer takes
 * it back (rb 1, t_lo >= t_exp). 7 days of 400 ms slots; the wall-clock length follows the chain's real slot pace.
 * Nothing on chain bounds it: t_exp sits inside the note (T2), never in a statement, and the circuit only asks
 * t_exp - t_hi - 1 and t_lo - t_exp to fall in [0, 2^40) slots. D-V13's "keep t_exp short" was the Ed25519-only window:
 * a bearer link's pk_B reaches the chain only in the claim itself, so the longer life lengthens the time a leaked link
 * can be claimed and the payer's funds wait, not a public key's exposure.
 */
export const CLAIM_LIFETIME_SLOTS = 1_512_000n;
/**
 * t_exp is rounded UP to this grid (one hour of slots): the link tells its holder the hour it was made, not the
 * checkpoint the payer's wallet planned at (the creation's landing slot is public; its plan time is not).
 */
export const CLAIM_EXPIRY_GRID_SLOTS = 9_000n;

/**
 * The t_exp of a new link payment planned on the checkpoint `cpSlot`: past the claim maturity (the window), then the
 * lifetime, on the hour grid. `expiresInSlots` (tests only: the web never sets it) replaces the lifetime, unrounded.
 */
export function claimExpiry(cpSlot: bigint, windowSlots: bigint, expiresInSlots?: number): bigint {
  if (expiresInSlots !== undefined) return cpSlot + windowSlots + BigInt(expiresInSlots);
  const t = cpSlot + windowSlots + CLAIM_LIFETIME_SLOTS;
  return ((t + CLAIM_EXPIRY_GRID_SLOTS - 1n) / CLAIM_EXPIRY_GRID_SLOTS) * CLAIM_EXPIRY_GRID_SLOTS;
}

/** The payer's claim-creation VJS: output 0 is the claim note, output 1 the payer's change. */
export async function buildClaimCreation(ctx: BuilderContext, notes: OwnNote[], t: ClaimTerms, rc: RootContext, id: string): Promise<Attempt> {
  if (t.tExp <= rc.tHi) throw new Error('t_exp must fall after the claim maturity');
  const plan = planVjs(notes, { kind: 'claim', ...t }, ctx.params, id);
  return buildAttempt(ctx, plan, rc);
}

/** The payee's claim (rb 0) into its own Styx note (default) or to an address (an exit, public). Needs PK's signature at submission. */
export async function buildClaimSpend(ctx: BuilderContext, note: OwnNote, rc: RootContext, id: string, payee: Payee = { kind: 'merge' }): Promise<Attempt> {
  if (note.okind !== 1 || !note.claim) throw new Error('not a claim note');
  return buildAttempt(ctx, planVjs([note], payee, ctx.params, id), rc);
}

/** The payer's refund (rb 1) from t_exp on, into its own Styx note. */
export async function buildClaimRefund(ctx: BuilderContext, note: OwnNote, rc: RootContext, id: string): Promise<Attempt> {
  if (note.okind !== 1 || !note.claim) throw new Error('not a claim note');
  return buildAttempt(ctx, planVjs([note], { kind: 'merge' }, ctx.params, id), rc);
}

/** The message pk_B signs: the statement digest the verifier's finalize returns (compact-v2 statement::digest). */
export function claimMessage(w: { vjs_digest(proof: Uint8Array, pub: Uint8Array, deployment: Uint8Array, submitter: Uint8Array, profile: number): Uint8Array }, proof: Uint8Array, pub: Uint8Array, deployment: Uint8Array, submitter: Uint8Array): Uint8Array {
  return w.vjs_digest(proof, pub, deployment, submitter, PROFILE_V61);
}

/* ---------------- the link (off chain) ---------------- */

/**
 * WP10e point 63 (founder 2026-10-07): a claim link is a BEARER link. The payer's wallet draws a one-time Ed25519 key
 * (`key`, 32 bytes from the CSPRNG); the claim note is owned by its public key (pkB), and the link carries the key
 * itself. Whoever holds the link redeems it by signing with that key, so no key of the payee ever reaches the chain,
 * and a link is like cash: it must be shared privately. The payer, who made the link, still sees the redemption moment
 * (WP10d r65: it computes the claim note's nullifier from its own link and the public landing data); that is inherent.
 * Format 2 carries the key; format 1 (bound to a payee's wallet key) is refused.
 */
export interface ClaimLink { v: bigint; psi: Uint8Array; r: Uint8Array; oRef: Uint8Array; tExp: bigint; pkB: Uint8Array; key?: Uint8Array; cm: Uint8Array; rho: Uint8Array }

const LINK_BYTES = 1 + 8 + 64 + 64 + 32 + 8 + 32 + 32 + 32;
/**
 * Envelope bearer links are format 3 (review F7, 2026-11-30): the same bytes as format 2 under another first byte, so
 * the classic wallet, which reads format 2 only, refuses an envelope link instead of looking for its note in the
 * classic pool, and the site routes it to the envelope wallet. Format 2, which both runtimes wrote before, is still
 * read (links shared before 2026-11-30, and the links this wallet keeps for a take-back).
 */
export const LINK_FORMAT = 3;
export const LEGACY_LINK_FORMAT = 2;

/** a fresh one-time link key and its public key (the note's PK) */
export function newLinkKey(rand: (n: number) => Uint8Array): { key: Uint8Array; pkB: Uint8Array } {
  const key = rand(32);
  if (key.length !== 32) throw new Error('link key size');
  return { key, pkB: ed25519.getPublicKey(key) };
}

export function encodeClaimLink(l: Omit<ClaimLink, 'pkB'> & { pkB?: Uint8Array }): string {
  if (!l.key || l.key.length !== 32) throw new Error('a claim link carries its one-time key');
  if (l.pkB && toHex(l.pkB) !== toHex(ed25519.getPublicKey(l.key))) throw new Error('claim link key');
  const b = concat(Uint8Array.of(LINK_FORMAT), u64le(l.v), l.psi, l.r, l.oRef, u64le(l.tExp), l.key, l.cm, l.rho);
  if (b.length !== LINK_BYTES) throw new Error('claim link size');
  return `styx-claim:${base64url(b)}`;
}

export function decodeClaimLink(text: string): ClaimLink {
  if (!text.startsWith('styx-claim:')) throw new Error('not a claim link');
  const b = fromBase64url(text.slice(11));
  if (b.length !== LINK_BYTES) throw new Error('claim link');
  if (b[0] === 1) throw new Error('an older link format, bound to a wallet key: ask the payer for a new link');
  if (b[0] !== LINK_FORMAT && b[0] !== LEGACY_LINK_FORMAT) throw new Error('claim link');
  const dv = new DataView(b.buffer, b.byteOffset);
  let o = 1;
  const take = (n: number) => { const x = b.slice(o, o + n); o += n; return x; };
  const v = dv.getBigUint64(o, true); o += 8;
  const psi = take(64); const r = take(64); const oRef = take(32);
  const tExp = dv.getBigUint64(o, true); o += 8;
  const key = take(32);
  return { v, psi, r, oRef, tExp, key, pkB: ed25519.getPublicKey(key), cm: take(32), rho: take(32) };
}

/** The claim note as the payee spends it, once its leaf position is known (from the landed VJS log, matched by cm). */
export function claimNoteFromLink(l: ClaimLink, at: { idx: number; g: bigint; era: bigint; landedAt?: number }): OwnNote {
  return {
    id: `claim:${toHex(l.cm)}`, v: l.v, a: 0n, kind: 0, okind: 1, d: 0n, beta: new Uint8Array(96), rho: l.rho, psi: l.psi, r: l.r, s: l.r,
    cm: l.cm, idx: at.idx, g: at.g, era: at.era, landedAt: at.landedAt, state: 'ready', claim: { pkB: l.pkB, oRef: l.oRef, tExp: l.tExp },
  };
}

/** The same note as the payer refunds it (d_ref = 0 and beta_ref, which only the payer holds). */
export function refundNote(l: ClaimLink, betaRef: Uint8Array, at: { idx: number; g: bigint; era: bigint }): OwnNote {
  return { ...claimNoteFromLink(l, at), id: `refund:${toHex(l.cm)}`, beta: betaRef };
}
