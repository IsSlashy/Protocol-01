/**
 * Routing of the unified system (founder 2026-09-28). Pure.
 *  - exactly 1 SOL or 0.1 SOL from the public wallet or a v1 note: the v1 path, exactly as today;
 *  - any other amount, and any payment from the v2 balance: the v2 path;
 *  - a v2 balance never pays into v1 through a public exit;
 *  - a v2 payment above the v2 balance while v1 notes are held: migrate_v1 of a v1
 *    note is offered, its residual shown first (SD 7.4);
 *  - one total balance with its v1 notes and v2 funds.
 * Every route still goes through the guard (guard.ts) before anything is sent.
 */
import { EXIT_GRID, V1_AMOUNTS, V_OUT_LIMIT, type PoolParams } from './constants.js';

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

export type RefuseReason = 'v2-into-v1' | 'insufficient' | 'exit-grid' | 'note-range' | 'v1-note-amount';

export interface Route {
  route: 'v1' | 'v2' | 'refused';
  reason?: RefuseReason;
  v1NoteId?: string;
  /** v2 from the public wallet: a deposit in doors must land (and mature) first */
  needsDeposit?: boolean;
  migration?: { v1NoteId: string; residual: string };
}

export const MIGRATION_RESIDUAL =
  'Moving this v1 note into your private balance goes through our relayer. At launch it sees your IP address next to the move and on your later payments, so it can tie the moved note to your later withdrawals and private payments. Using a key of your own instead makes the chain tie that address to the new note.';

const isV1Amount = (a: bigint) => V1_AMOUNTS.includes(a);

function v2Checks(inp: RouteInput): RefuseReason | null {
  const p = inp.params;
  if (inp.to.kind === 'address') {
    if (inp.v1PoolAccounts.includes(inp.to.address)) return 'v2-into-v1';
    if (inp.amount < p.V_exit || inp.amount >= V_OUT_LIMIT || inp.amount % EXIT_GRID !== 0n) return 'exit-grid';
  } else if (inp.amount < p.V_min || inp.amount > p.C_note) return 'note-range';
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
  // above the v2 balance: offer migrate_v1 of a v1 note when that closes the gap
  const gap = need - inp.v2Ready;
  const v1 = [...inp.v1Notes].sort((a, b) => (a.lamports < b.lamports ? -1 : a.lamports > b.lamports ? 1 : 0)).find((n) => n.lamports >= gap)
    ?? [...inp.v1Notes].sort((a, b) => (a.lamports > b.lamports ? -1 : 1))[0];
  if (v1 && inp.v2Ready + v1.lamports >= need) return { route: 'v2', migration: { v1NoteId: v1.id, residual: MIGRATION_RESIDUAL } };
  return { route: 'refused', reason: 'insufficient' };
}

export function routeSend(inp: RouteInput): Route {
  switch (inp.source) {
    case 'public-wallet':
      if (isV1Amount(inp.amount)) {
        if (inp.publicLamports < inp.amount) return { route: 'refused', reason: 'insufficient' };
        return { route: 'v1' };
      }
      return v2Route(inp, true);
    case 'v1-note': {
      const n = inp.v1Notes.find((x) => x.lamports === inp.amount);
      if (isV1Amount(inp.amount) && n) return { route: 'v1', v1NoteId: n.id };
      // a v1 note never pays another amount on v1: the v2 path, with migration if needed
      return v2Route({ ...inp, source: 'v2-balance' }, false);
    }
    case 'v2-balance':
      return v2Route(inp, false);
    case 'auto': {
      if (isV1Amount(inp.amount)) {
        const n = inp.v1Notes.find((x) => x.lamports === inp.amount);
        if (n) return { route: 'v1', v1NoteId: n.id };
      }
      const v2 = v2Route(inp, false);
      if (v2.route !== 'refused' || v2.reason !== 'insufficient') return v2;
      if (isV1Amount(inp.amount) && inp.publicLamports >= inp.amount) return { route: 'v1' };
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
