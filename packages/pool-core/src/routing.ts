/**
 * Routing of the unified system. Pure.
 * Founder decision 2026-10-04 points 4 and 8 (it replaces the routing of
 * 2026-09-28): ONE amount field; EVERY send takes the v2 path, exactly 0.1, 1
 * and 10 SOL included, so its amount stays hidden in the commitment.
 *  - the amount field refuses anything above the note cap C_note (10 SOL) and
 *    anything above what the user holds privately, before any proof starts;
 *  - v1 notes the user holds (0.1, 1 and 10 SOL pools) pay only by migrate_v1
 *    into v2 first (residual shown first), never by a public v1 withdrawal;
 *  - a v2 balance never pays into v1 through a public exit;
 *  - one total balance with its v1 notes and v2 funds.
 * Every route still goes through the guard (guard.ts) before anything is sent.
 */
import { EXIT_GRID, V1_POOL_DENOMINATIONS, V_OUT_LIMIT, type PoolParams } from './constants.js';

export interface V1NoteRef { id: string; lamports: bigint }

export interface RouteInput {
  amount: bigint;
  source: 'public-wallet' | 'v1-note' | 'v2-balance' | 'auto';
  /** an address (a public payout) or a Styx request (an internal payment) */
  to: { kind: 'address'; address: string } | { kind: 'request' };
  v2Ready: bigint;
  v1Notes: V1NoteRef[];
  publicLamports: bigint;
  params: PoolParams;
  /** v1 pool accounts (vault, pool PDAs): a v2 exit never pays into them */
  v1PoolAccounts: string[];
}

export type RefuseReason = 'v2-into-v1' | 'insufficient' | 'exit-grid' | 'note-range' | 'above-cap';

export interface Migration { v1NoteId: string; v1NoteIds: string[]; residual: string }

export interface Route {
  route: 'v2' | 'refused';
  reason?: RefuseReason;
  /** v2 from the public wallet: a deposit in doors must land (and mature) first */
  needsDeposit?: boolean;
  /** held v1 notes moved into v2 first (migrate_v1), the residual shown before anything */
  migration?: Migration;
}

/** The inline line the amount field shows for each refusal, before any proof starts. */
export const REFUSE_MESSAGES: Record<RefuseReason, string> = {
  'above-cap': 'The most one payment can move is 10 SOL.',
  insufficient: 'This is more than your private balance.',
  'exit-grid': 'A payment to an address is a multiple of 0.0001 SOL and at least 0.0016 SOL.',
  'note-range': 'A private payment is at least 0.00225 SOL.',
  'v2-into-v1': 'This address is a pool account: a payment cannot go there.',
};

export const MIGRATION_RESIDUAL =
  'Moving this v1 note into your private balance goes through our relayer. At launch it sees your IP address next to the move and on your later payments, so it can tie the moved note to your later withdrawals and private payments. Using a key of your own instead makes the chain tie that address to the new note. The amount of the move (the pool of the note: 0.1, 1 or 10 SOL) and its time are public.';

function v2Checks(inp: RouteInput): RefuseReason | null {
  const p = inp.params;
  if (inp.amount > p.C_note) return 'above-cap';
  if (inp.to.kind === 'address') {
    if (inp.v1PoolAccounts.includes(inp.to.address)) return 'v2-into-v1';
    if (inp.amount < p.V_exit || inp.amount >= V_OUT_LIMIT || inp.amount % EXIT_GRID !== 0n) return 'exit-grid';
  } else if (inp.amount < p.V_min) return 'note-range';
  return null;
}

const byLamports = (a: V1NoteRef, b: V1NoteRef) => (a.lamports < b.lamports ? -1 : a.lamports > b.lamports ? 1 : 0);

/** The v1 notes to migrate so that v2Ready + their value covers need: one note when one suffices (the smallest), else the largest first. */
export function chooseMigration(notes: V1NoteRef[], gap: bigint): V1NoteRef[] | null {
  const ok = notes.filter((n) => V1_POOL_DENOMINATIONS.includes(n.lamports));
  const one = [...ok].sort(byLamports).find((n) => n.lamports >= gap);
  if (one) return [one];
  const out: V1NoteRef[] = [];
  let sum = 0n;
  for (const n of [...ok].sort(byLamports).reverse()) {
    out.push(n); sum += n.lamports;
    if (sum >= gap) return out;
  }
  return null;
}

function v2Route(inp: RouteInput, fromPublic: boolean): Route {
  const bad = v2Checks(inp);
  if (bad) return { route: 'refused', reason: bad };
  const need = inp.amount + inp.params.F;
  if (fromPublic) {
    if (inp.publicLamports < need) return { route: 'refused', reason: 'insufficient' };
    return { route: 'v2', needsDeposit: true };
  }
  if (inp.v2Ready >= need) return { route: 'v2' };
  // above the v2 balance: held v1 notes move into v2 first, never a public v1 withdrawal
  const picked = chooseMigration(inp.v1Notes, need - inp.v2Ready);
  if (picked) return { route: 'v2', migration: { v1NoteId: picked[0].id, v1NoteIds: picked.map((n) => n.id), residual: MIGRATION_RESIDUAL } };
  return { route: 'refused', reason: 'insufficient' };
}

export function routeSend(inp: RouteInput): Route {
  switch (inp.source) {
    case 'public-wallet':
      return v2Route(inp, true);
    case 'v1-note':
    case 'v2-balance':
      return v2Route(inp, false);
    case 'auto': {
      const v2 = v2Route(inp, false);
      if (v2.route !== 'refused' || v2.reason !== 'insufficient') return v2;
      return v2Route(inp, true);
    }
  }
}

export interface TotalBalance { totalLamports: bigint; v1Lamports: bigint; v2Lamports: bigint }

export function totalBalance(b: { v1Notes: V1NoteRef[]; v2Ready: bigint; v2Maturing: bigint }): TotalBalance {
  const v1 = b.v1Notes.reduce((s, n) => s + n.lamports, 0n);
  const v2 = b.v2Ready + b.v2Maturing;
  return { totalLamports: v1 + v2, v1Lamports: v1, v2Lamports: v2 };
}
