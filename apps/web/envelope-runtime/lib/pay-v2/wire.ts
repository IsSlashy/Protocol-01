"use client";

import { createContext, useContext } from "react";
import type { DepositSigner, OneTimeDepositView, PrivateBalanceView, StyxWalletView, WalletSetupView } from "@/envelope-runtime/lib/pay-v2/core";

/**
 * Where the classic screens get the client core when the v2 switch is on. The integration provides the real wallet
 * (createStyxWallet of @protocol-01/pool-core, unlocked) and a deposit signer through `PayV2Context.Provider`
 * around PayApp; until then the value is null and every v2 screen says the private balance is not connected and
 * offers no action.
 */
export interface PayV2Value {
  relayReady?: boolean;
  mirrorUnavailable?: boolean;
  wallet: StyxWalletView | null;
  depositSigner: DepositSigner | null;
  /** create or unlock at the first send (point 8); absent = the integration has not wired it */
  setup?: WalletSetupView | null;
  /** the plug-and-play private balance; absent for a balance made the earlier way (the setup dialog) */
  privateBalance?: PrivateBalanceView | null;
  /** the integration is still opening the private balance (the screens say so, never "not connected") */
  opening?: boolean;
  /** The requested envelope profile could not be verified. Reopen only after a new chain read. */
  retryEnvelopePool?: () => void;
  /**
   * Founder 2026-10-15: the v1 pool scan runs on demand only ("Look for my old v1 funds"), the same for every wallet.
   * What it finds joins the balance and pays through migrate_v1, as before. Absent: this build finds no v1 notes.
   */
  v1Funds?: { find(): Promise<{ count: number; lamports: bigint }> } | null;
  /**
   * sdkv2-2026-10-17 (founder pick): /app opens a partner site's balance from its words (pool-core
   * partnerBalanceWords of this balance's own), in memory, to show it and sweep it into this balance. Absent in a
   * partner frame and in a build without the v2 core.
   */
  partnerBalance?: { open(words: string[]): Promise<{ wallet: StyxWalletView; close(): void }> } | null;
  /**
   * Option d (founder pick 2026-10-15; wallet-2026-11-04): deposits from a one-time address the 24 words give, funded
   * by a Solana Pay request from any wallet or exchange, by default. Absent: deposits go from `depositSigner`.
   */
  oneTimeDeposit?: OneTimeDepositView | null;
}

export const PayV2Context = createContext<PayV2Value>({ wallet: null, depositSigner: null });

export function usePayV2(): PayV2Value {
  return useContext(PayV2Context);
}
