import { mintedValue } from "@protocol-01/pool-core";
import type { StyxWalletView } from "@/lib/pay-v2/core";
import { missingFor } from "@/lib/pay-v2/scheduled";

/**
 * What the light tab's funding does for an amount the user chose (sdkux-2026-10-17, founder: "let me deposit the
 * amount of SOL I choose, within the protocol rules"). The amount goes from the user's own Styx balance to the partner
 * balance. When that balance lacks it, the wallet deposits ONE door first, the smallest the core's planner takes
 * (pool-core planPaymentTopUp with oneDoor: a door that does not add up to the payment and leaves a change of 0 or at
 * least V_min comes first): never a second door, which would wait 1 to 6 hours. What the door brings beyond the
 * payment stays in the user's own balance.
 *
 *   from-balance: nothing is deposited; `keeps` is what the user's balance holds after
 *   door: `door` is deposited (its treasury fee `fee`); `keeps` is what the user's balance holds after
 *   over-door: no single door covers it; `reach` is the most one door makes possible now, `max` the largest door
 */
export type FundingPlan =
  | { kind: "from-balance"; amount: bigint; keeps: bigint }
  | { kind: "door"; amount: bigint; door: bigint; fee: bigint; keeps: bigint }
  | { kind: "over-door"; amount: bigint; reach: bigint; max: bigint };

export function fundingPlan(wallet: StyxWalletView, amount: bigint): FundingPlan {
  const p = wallet.poolParams();
  const bal = wallet.balance();
  const maturing = bal.v2.maturing.reduce((s, n) => s + n.v, 0n);
  const held = bal.v2.ready + maturing;
  if (missingFor({ amount, fee: p.F, ready: bal.v2.ready, maturing }) === 0n) return { kind: "from-balance", amount, keeps: held - amount - p.F };
  const pieces = wallet.planPaymentTopUp?.({ amountLamports: amount, oneDoor: true }) ?? null;
  if (pieces && pieces.length === 0) return { kind: "from-balance", amount, keeps: held - amount - p.F };
  if (!pieces || pieces.length !== 1) {
    const max = p.doors.reduce((m, d) => (d > m ? d : m), 0n);
    return { kind: "over-door", amount, reach: wallet.oneDoorReach?.() ?? 0n, max };
  }
  const door = pieces[0];
  const minted = mintedValue(door, p.depositFeeBps);
  return { kind: "door", amount, door, fee: door - minted, keeps: held + minted - amount - p.F };
}
