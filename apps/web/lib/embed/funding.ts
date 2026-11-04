import { mintedValue } from "@protocol-01/pool-core";
import type { StyxWalletView } from "@/lib/pay-v2/core";
import { missingFor } from "@/lib/pay-v2/scheduled";

/**
 * What the light tab's funding does for an amount the user chose (sdkux-2026-10-17, founder: "let me deposit the
 * amount of SOL I choose, within the protocol rules"). The amount goes from the user's own Styx balance to the partner
 * balance. When that balance lacks it, the wallet deposits ONE door first, the smallest the core's planner takes
 * (pool-core planPaymentTopUp with oneDoor: a door that does not add up to the payment and leaves a change of 0 or at
 * least V_min comes first). What the door brings beyond the payment stays in the user's own balance.
 *
 * framedesign-2026-10-20 (founder decision: several deposits in a row, an explicit choice per funding): when no single
 * door covers it, the core's planner may take two doors, deposited one right after the other (largest first), with the
 * warning that deposits close together from one wallet can be added up and linked to the payment. Never more than two:
 * the payment from the user's balance is ONE VJS, at most two notes.
 *
 *   from-balance: nothing is deposited; `keeps` is what the user's balance holds after
 *   door: `door` is deposited (its treasury fee `fee`); `keeps` is what the user's balance holds after
 *   doors: `doors` are deposited one after the other, largest first (their fees `fee`); `keeps` as above
 *   too-large: no top-up of at most two doors covers it; `reach` is the most that can be added now
 */
export type FundingPlan =
  | { kind: "from-balance"; amount: bigint; keeps: bigint }
  | { kind: "door"; amount: bigint; door: bigint; fee: bigint; keeps: bigint }
  | { kind: "doors"; amount: bigint; doors: bigint[]; fee: bigint; keeps: bigint }
  | { kind: "too-large"; amount: bigint; reach: bigint };

export function fundingPlan(wallet: StyxWalletView, amount: bigint, maxDoorSum?: bigint): FundingPlan {
  const p = wallet.poolParams();
  const bal = wallet.balance();
  const maturing = bal.v2.maturing.reduce((s, n) => s + n.v, 0n);
  const held = bal.v2.ready + maturing;
  if (missingFor({ amount, fee: p.F, ready: bal.v2.ready, maturing }) === 0n) return { kind: "from-balance", amount, keeps: held - amount - p.F };
  // privacy-2026-11 fix 2: the core draws the door; `maxDoorSum` (the wallet's SOL, once read) keeps it within reach
  const cap = maxDoorSum === undefined ? {} : { maxDoorSum };
  const pieces = wallet.planPaymentTopUp?.({ amountLamports: amount, oneDoor: true, ...cap }) ?? null;
  if (pieces && pieces.length === 0) return { kind: "from-balance", amount, keeps: held - amount - p.F };
  if (!pieces || pieces.length !== 1) {
    const two = wallet.planPaymentTopUp?.({ amountLamports: amount, ...cap }) ?? null;
    if (two && two.length === 2) {
      const doors = [...two].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
      const brought = doors.reduce((s, d) => s + mintedValue(d, p.depositFeeBps), 0n);
      return { kind: "doors", amount, doors, fee: doors[0] + doors[1] - brought, keeps: held + brought - amount - p.F };
    }
    return { kind: "too-large", amount, reach: wallet.twoDoorReach?.() ?? 0n };
  }
  const door = pieces[0];
  const minted = mintedValue(door, p.depositFeeBps);
  return { kind: "door", amount, door, fee: door - minted, keeps: held + minted - amount - p.F };
}

/** A chained funding's name for pool-core's deposit (`chain`): drawn at the user's confirm, 32 hex digits. */
export function newChainId(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
