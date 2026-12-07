/**
 * The own-deposit withdrawal (founder decision 2026-12-07): a user may always take back, to their own wallet, a note
 * they deposited themselves, after a plain warning that the withdrawal is public and ties the money to them.
 *
 * On a fixed-envelope pool every check of a public withdrawal blocks with no override. Some of those checks protect
 * only the link between the user's own deposit and the user's own withdrawal. On this path, and on this path only,
 * they become notices. Every check that protects the user against someone else (a payer who knows when it paid, an
 * exchange transfer, a stale checkpoint) stays exactly as it is.
 *
 * The path is narrow by construction: the user confirmed the warning, the destination is the connected wallet or one
 * of the user's own deposit wallets, and EVERY spent note is a deposit this wallet made itself. A note received from
 * someone else, a change note (its money may come from a received payment) and a moved v1 note never qualify.
 *
 * Pure: no I/O. The wallet (wallet/core.ts) feeds it from the vault and applies it inside its guard, on every check
 * (the plan, before the proof, before every hand-over), from the vault's facts of that moment.
 */
import type { GuardReason, ReasonCode } from './guard';
import type { ExactExitReason } from './linkChecks';

/**
 * Where a spent note comes from, as the vault records it:
 * - 'wallet-deposit': a public deposit this device started and a wallet signed (its deposit entry, written before the
 *   signature, names that wallet and no one-time key);
 * - 'unrecorded-deposit': a public deposit of this wallet's own secrets whose signer this device did not record as a
 *   wallet: found again from the 24 words, or made from a one-time key (anyone may have funded that key);
 * - 'other': anything else (a received payment, a claimed link, a change, a moved v1 note, an unknown entry).
 */
export type SpendOrigin = 'wallet-deposit' | 'unrecorded-deposit' | 'other';

export interface OwnDepositSpend {
  origin: SpendOrigin;
  /** the address that signed the deposit, as the vault records it */
  depositAddress?: string;
}

/** the part of a vault entry the origin is read from */
export interface OriginEntry { id: string; type: string; data: Record<string, string> }

/**
 * The origin of one spent note, from its vault entry and the vault's deposit entries. Fails closed: whatever is not
 * provably a public deposit of this wallet is 'other'.
 *
 * A note entry with kind '1' is a deposit leaf: the scan writes one only for a deposit event whose X is this wallet's
 * own (a deposit entry it wrote before signing, or the X the 24 words derive), with 'publicDeposit' unless the event is
 * a moved v1 note ('migrated'). A payment received carries 'received' and kind '0'; a change or a claimed link is
 * kind '0' too.
 */
export function spendOrigin(note: OriginEntry | undefined, all: Iterable<OriginEntry>): OwnDepositSpend {
  if (!note || note.type !== 'note') return { origin: 'other' };
  const d = note.data;
  if (d.kind !== '1' || d.publicDeposit !== '1' || d.migrated === '1' || d.received === '1' || !d.address) return { origin: 'other' };
  const entries: OriginEntry[] = [];
  for (const e of all) if (e.type === 'deposit' && e.data.noteId === note.id) entries.push(e);
  const dep = entries.length === 1 ? entries[0] : undefined;
  const byWallet = !!dep && dep.data.otk === undefined && !dep.data.notSentAt && dep.data.address === d.address;
  return { origin: byWallet ? 'wallet-deposit' : 'unrecorded-deposit', depositAddress: d.address };
}

export interface OwnDepositExitInput {
  /** the user accepted the plain warning for this very withdrawal */
  confirmed: boolean;
  /** where the withdrawal goes */
  destination: string | undefined;
  /** the wallet the app connected, null when none */
  connected: string | null;
  /** every wallet the local record names as a deposit wallet of the user */
  depositWallets: readonly string[];
  /** every note the withdrawal spends */
  spends: readonly OwnDepositSpend[];
}

export type OwnDepositExitRefusal = 'not-confirmed' | 'no-destination' | 'foreign-destination' | 'no-spend' | 'not-own-deposit';

/**
 * Why a withdrawal is NOT an own-deposit withdrawal, or null when it is one. The rule:
 * 1. the user confirmed the warning;
 * 2. the destination is the connected wallet or one of the user's own deposit wallets;
 * 3. at least one note is spent, and every spent note is a deposit of this wallet ('wallet-deposit' or
 *    'unrecorded-deposit') that goes back to the very address that signed it (so two wallets of the user, or a one-time
 *    key someone else may have funded, are never tied together by this path).
 */
export function ownDepositExitRefusal(i: OwnDepositExitInput): OwnDepositExitRefusal | null {
  if (i.confirmed !== true) return 'not-confirmed';
  const to = i.destination;
  if (!to) return 'no-destination';
  if (to !== i.connected && !i.depositWallets.includes(to)) return 'foreign-destination';
  if (i.spends.length === 0) return 'no-spend';
  for (const s of i.spends) {
    // review 2026-12-07: the warning says the money returns to the wallet of the deposit, so the rule says it too. A
    // note a wallet deposited never leaves by this path to another wallet of the user: that would tie two of their
    // wallets together in public, which the warning does not state
    if ((s.origin === 'wallet-deposit' || s.origin === 'unrecorded-deposit') && !!s.depositAddress && s.depositAddress === to) continue;
    return 'not-own-deposit';
  }
  return null;
}

export function ownDepositExitEligible(i: OwnDepositExitInput): boolean {
  return ownDepositExitRefusal(i) === null;
}

/**
 * The checks that only protect the link between the user's own deposit and the user's own withdrawal. On the
 * own-deposit path they are notices:
 * - crowd, timing, top-up-sum, top-up-combo: how well the user's deposits hide among the other deposits;
 * - payee-edge, self-link, funders-unknown: the destination is, or may be, a wallet tied to the user's deposits;
 * - recurrence: the user's own wallet was a destination before.
 * Not in this list, so still blocking: exit-crowd (a payer who knows when it paid the user), exchange-inflow,
 * guard-data, request-time, and exact-exit when the amount equals a payment received.
 */
export const OWN_DEPOSIT_EXIT_NOTICES: readonly ReasonCode[] = Object.freeze([
  'crowd', 'timing', 'top-up-sum', 'top-up-combo', 'payee-edge', 'self-link', 'funders-unknown', 'recurrence',
] as ReasonCode[]);

/**
 * The guard's reasons on the own-deposit path: a copy where the checks of OWN_DEPOSIT_EXIT_NOTICES no longer block.
 * 'exact-exit' stops blocking only when the amount is merely not a standard size (`exactExit` 'not-standard': it tells
 * the deposit it comes from, which the user accepted); an amount that equals a payment received keeps blocking.
 */
export function relaxOwnDepositExit(reasons: readonly GuardReason[], exactExit: ExactExitReason | null): GuardReason[] {
  return reasons.map((r) => {
    if (!r.blocking) return r;
    if (OWN_DEPOSIT_EXIT_NOTICES.includes(r.code)) return { ...r, blocking: false };
    if (r.code === 'exact-exit' && exactExit === 'not-standard') return { ...r, blocking: false };
    return r;
  });
}
