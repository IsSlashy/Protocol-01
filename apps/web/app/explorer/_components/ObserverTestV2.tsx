"use client";

import { memo } from "react";
import { useT } from "@/i18n";
import { LedgerRow } from "./ObserverTest";

/**
 * The Observer Test for Styx v2 (founder point 52): one payment on a transparent chain, next to what anyone reading
 * Solana sees of the same payment in v2, from docs/WHITEPAPER-v2.md section 2.3:
 *
 *  1. a deposit, earlier: public, the wallet, its size (one of ten) and its time (W13);
 *  2. the payment: a pool transaction signed and paid for by the relayer (W6), public payout 0 (W10), two nullifiers,
 *     two new commitments and two sealed records of 1,344 bytes (W9, W25), one circuit-8 proof of 173,664 bytes (W52),
 *     and no commitment of the note it spends (W25).
 *
 * The footnote says what the drawing cannot: a withdrawal's amount and destination are public, and matching by time
 * or amount remains in quiet periods (W14, W15). Illustrative accounts, the DEMO chip says so in both locales.
 */

const PAYER = "7xKQ…3fUw";
const PAYEE_WALLET = "9mPa…Rt2c";
const RELAYER = "Rly2…v9Kc";
const MEMO = "“monthly-plan”";

function ObserverTestV2() {
  const t = useT();
  const k = (key: string) => t(`v2site.explorer.observer.${key}`);

  return (
    <div className="cx-observer" data-testid="explorer-v2-observer">
      <p className="cx-observer-demo">
        <span className="styx-chip">{t("demo.badge")}</span>
      </p>

      <div className="styx-grid styx-grid-3">
        <div className="styx-card">
          <p className="styx-card-label">{k("standardChain")}</p>
          <LedgerRow label={k("from")} value={PAYER} />
          <LedgerRow label={k("to")} value={PAYEE_WALLET} />
          <LedgerRow label={k("amount")} value="0.37 SOL" />
          <LedgerRow label={k("memo")} value={MEMO} />
        </div>

        <div className="styx-card">
          <p className="styx-card-label cx-observer-leg">
            <span className="styx-dot" aria-hidden="true" />
            {k("legDeposit")}
          </p>
          <LedgerRow label={k("from")} value={PAYER} />
          <LedgerRow label={k("to")} value={k("pool")} />
          <LedgerRow label={k("amount")} value={k("depositSize")} />
          <LedgerRow label={k("memo")} sealed />
        </div>

        <div className="styx-card">
          <p className="styx-card-label cx-observer-leg">
            <span className="styx-dot" aria-hidden="true" />
            {k("legPool")}
          </p>
          <LedgerRow label={k("signer")} value={`${k("relayer")} · ${RELAYER}`} />
          <LedgerRow label={k("receiver")} sealed />
          <LedgerRow label={k("amount")} sealed />
          <LedgerRow label={k("payout")} value={k("payoutValue")} />
          <LedgerRow label={k("nullifiers")} value={k("nullifiersValue")} />
          <LedgerRow label={k("outputs")} value={k("outputsValue")} />
          <LedgerRow label={k("records")} value={k("recordsValue")} />
          <LedgerRow label={k("proof")} value={k("proofValue")} seal />
          <LedgerRow label={k("spentNote")} sealed />
        </div>
      </div>

      <p className="cx-observer-note">{k("footnote")}</p>
    </div>
  );
}

export default memo(ObserverTestV2);
