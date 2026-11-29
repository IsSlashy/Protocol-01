import { GUARD_THRESHOLD, GUARD_WINDOW_SECONDS } from '../constants';
import { toHex } from '../felt';
import { crowdGroups } from '../guard';
import type { SyncedEvent } from '../sync';
import type { Statement } from '../vjs';

type PublicBounds = Pick<Statement, 'tLo' | 'g' | 'bDep' | 'bExit'>;

/** Necessary public floor. Only evidence already on the ledger at the proof's checkpoint contributes. */
function groupLeaves(events: readonly SyncedEvent[], pool: Uint8Array, st: Pick<PublicBounds, 'g' | 'tLo'>, checkpointTime: bigint, maturitySeconds: number): number[] {
  const eligible = new Map<string, number>();
  const matureAt = Number(checkpointTime) - maturitySeconds;
  const windowStart = Number(checkpointTime) - GUARD_WINDOW_SECONDS;
  function* links() {
    for (const e of events) {
      if (e.kind !== 'deposit' || e.log.migrated || !e.depositor?.funder || e.meta.slot <= 0n || e.meta.slot > st.tLo) continue;
      if (e.depositor.pool.length !== pool.length || !e.depositor.pool.every((v, i) => v === pool[i])) continue;
      const address = toHex(e.depositor.signer);
      if (BigInt(e.log.tree) === st.g && e.log.door > 0n && e.meta.unixTs > 0 && e.meta.unixTs >= windowStart && e.meta.unixTs <= matureAt) {
        eligible.set(address, Math.min(eligible.get(address) ?? Infinity, e.log.idx));
      }
      yield { address, funder: toHex(e.depositor.funder) };
    }
  }
  const groups = crowdGroups([], [], links());
  const leaves = new Map<string, number>();
  for (const [address, idx] of eligible) {
    const group = groups.key(address);
    leaves.set(group, Math.min(leaves.get(group) ?? Infinity, idx));
  }
  return [...leaves.values()].sort((a, b) => a - b);
}

export function envelopeDepositGroups(events: readonly SyncedEvent[], pool: Uint8Array, st: PublicBounds, checkpointTime: bigint, maturitySeconds: number): number {
  return groupLeaves(events, pool, st, checkpointTime, maturitySeconds).filter(idx => BigInt(idx) < st.bDep && BigInt(idx) < st.bExit).length;
}

/** Caches the most recent public checkpoint query without retaining per-payment data. */
export function envelopeCrowdCheck(replica: { events: SyncedEvent[] }, pool: Uint8Array) {
  let last: { key: string; end?: SyncedEvent; thresholdLeaf?: number } | undefined;
  return (st: PublicBounds & Pick<Statement, 'vOut'>, timestamp: bigint, maturity: number): boolean => {
    // The proof binds vOut. Only a public payout needs the independent-depositor floor.
    if (st.vOut === 0n) return true;
    const key = [replica.events.length, st.tLo, timestamp, st.g, maturity].join('/');
    const end = replica.events[replica.events.length - 1];
    if (last?.key !== key || last.end !== end) {
      last = { key, end, thresholdLeaf: groupLeaves(replica.events, pool, st, timestamp, maturity)[GUARD_THRESHOLD - 1] };
    }
    const i = last.thresholdLeaf;
    return i !== undefined && BigInt(i) < st.bDep && BigInt(i) < st.bExit;
  };
}
