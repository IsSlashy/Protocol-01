"use client";

import { memo } from "react";
import { useT } from "@/i18n";

/**
 * The Observer Test: one payment on a transparent chain, next to what the
 * chain shows for the same payment made through this web app.
 *
 * REWRITTEN ON 2026-09-30, because the Styx column described a path the web
 * app no longer takes. It showed one transaction signed by the payer's own
 * wallet with a circuit-3 proof. The web path (README.md at 869de581, "Try it"
 * and "What v1 does protect") is two transactions:
 *
 *  1. your payment: your wallet pays this deployment in public, 1 SOL plus the
 *     fees (a 0.3% protocol fee and a 1% operator fee);
 *  2. the spend, later: a key that is not your wallet spends an older note the
 *     deployment handed you, on one circuit-7 proof that publishes no
 *     commitment, paying 0.995 SOL to a payout address derived for that note.
 *
 * So the columns differ where the chain really differs, and the footnote says
 * what the drawing cannot: a chain reader cannot match the two by fingerprint,
 * this deployment can (it issued the note), timing on a quiet pool can, and the
 * amount stays public (every note is 1 SOL).
 *
 * i18n: every label is a t() call on explorer.observer.*. The VALUES are
 * locale-neutral by construction (accounts, amounts, a circuit name, a
 * block-glyph redaction for the fields a spend does not carry), except the
 * payment's amount, which names its fees and so is a key.
 *
 * These are not records: no company is named and no account is real. The DEMO
 * chip above the grid says so in both locales (demo.badge).
 */

/** Illustrative accounts, truncated the way an explorer prints them. */
const PAYER = "7xKQ…3fUw";
const PAYEE_WALLET = "9mPa…Rt2c";
const DEPLOYMENT = "5tLL…aR9k";
const SIGNER = "8hRz…Wq3N";
const PAYOUT = "4vTn…8qLd";
const MEMO = "“monthly-plan”";

/**
 * A redaction, not a word: the fields a spend does not carry. Block glyphs read
 * the same in every language, and .styx-redacted turns them into a faint bar.
 */
const SEALED = "██████";

export function LedgerRow({
  label,
  value,
  sealed,
  seal,
}: {
  label: string;
  value?: string;
  sealed?: boolean;
  /** The cyan tick before the value: something the chain verifies. */
  seal?: boolean;
}) {
  return (
    <div className="styx-row">
      <span className="styx-row-key">{label}</span>
      <span className="styx-row-leader" aria-hidden="true" />
      {sealed ? (
        /* Hidden from assistive technology: a screen reader then reads the row
           as a key with no value, which is what an absent field is. */
        <span className="styx-row-value styx-redacted" aria-hidden="true">
          {SEALED}
        </span>
      ) : (
        <span className="styx-row-value">
          {seal ? (
            <span className="styx-check" aria-hidden="true">
              &#10003;
            </span>
          ) : null}
          {value}
        </span>
      )}
    </div>
  );
}

function ObserverTest() {
  const t = useT();

  return (
    <div className="cx-observer">
      {/* The rows below are an illustration. demo.badge is "DEMO" in both
          dictionaries, so the disclosure survives the locale. */}
      <p className="cx-observer-demo">
        <span className="styx-chip">{t("demo.badge")}</span>
      </p>

      <div className="styx-grid styx-grid-3">
        {/* An ordinary transfer, as anyone reads it: one transaction. */}
        <div className="styx-card">
          <p className="styx-card-label">{t("explorer.observer.standardChain")}</p>
          <LedgerRow label={t("explorer.observer.from")} value={PAYER} />
          <LedgerRow label={t("explorer.observer.to")} value={PAYEE_WALLET} />
          <LedgerRow label={t("explorer.observer.amount")} value="1 SOL" />
          <LedgerRow label={t("explorer.observer.memo")} value={MEMO} />
        </div>

        {/* Through this web app, leg one: your public payment. */}
        <div className="styx-card">
          <p className="styx-card-label cx-observer-leg">
            <span className="styx-dot" aria-hidden="true" />
            {t("explorer.observer.legPay")}
          </p>
          <LedgerRow label={t("explorer.observer.from")} value={PAYER} />
          <LedgerRow label={t("explorer.observer.to")} value={DEPLOYMENT} />
          <LedgerRow label={t("explorer.observer.amount")} value={t("explorer.observer.payAmount")} />
          <LedgerRow label={t("explorer.observer.memo")} sealed />
        </div>

        {/* Leg two, later: the spend of an older note, on circuit 7. */}
        <div className="styx-card">
          <p className="styx-card-label cx-observer-leg">
            <span className="styx-dot" aria-hidden="true" />
            {t("explorer.observer.legSpend")}
          </p>
          <LedgerRow label={t("explorer.observer.from")} value={SIGNER} />
          <LedgerRow label={t("explorer.observer.to")} value={PAYOUT} />
          <LedgerRow label={t("explorer.observer.amount")} value="0.995 SOL" />
          <LedgerRow label={t("explorer.observer.memo")} sealed />
          <LedgerRow label={t("explorer.observer.proof")} value="C7 · spend" seal />
          <LedgerRow label={t("explorer.observer.commitment")} sealed />
        </div>
      </div>

      {/* The grid's footnote: what the drawing cannot show. */}
      <p className="cx-observer-note">{t("explorer.observer.footnote")}</p>
    </div>
  );
}

export default memo(ObserverTest);
