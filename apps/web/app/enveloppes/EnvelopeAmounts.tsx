"use client";

import { useId, useState } from "react";
import { useLocale } from "@/i18n";
import styles from "./EnvelopeAmounts.module.css";

// Snapshot of the trial configuration at devnet slot 527484229. This view never signs.
const trialAmounts = [1, 2, 3, 4, 5, 10, 20, 50, 100] as const;
const sendReserve = 650_000n;
const poolContribution = 469n;

export default function EnvelopeAmounts() {
  const { t, locale } = useLocale();
  const group = useId();
  const [selected, setSelected] = useState<number>(1);
  const face = BigInt(selected) * 1_000_000_000n;
  const depositFee = face / 100n;
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 9 });
  function sol(amount: bigint) {
    // All trial quotes are below 102 SOL, where Number resolves individual lamports.
    return number.format(Number(amount) / 1_000_000_000) + " SOL";
  }

  return (
    <div className={styles.panel}>
      <fieldset>
        <legend className="styx-h3">{t("v2site.envelopes.choose")}</legend>
        <div className={styles.amounts}>
          {trialAmounts.map(value => (
            <label key={value}>
              <input type="radio" name={group} value={value} checked={selected === value} onChange={() => setSelected(value)} />
              <span>{value} <small>SOL</small></span>
            </label>
          ))}
        </div>
      </fieldset>
      <div>
        <p className="styx-overline">{t("v2site.envelopes.estimate")}</p>
        <dl className={styles.terms}>
          <div><dt>{t("v2site.envelopes.face")}</dt><dd>{sol(face)}</dd></div>
          <div><dt>{t("v2site.envelopes.depositFee")}</dt><dd>{sol(depositFee)}</dd></div>
          <div><dt>{t("v2site.envelopes.reserve")}</dt><dd>{sol(sendReserve)}</dd></div>
          <div><dt>{t("v2site.envelopes.contribution")}</dt><dd>{sol(poolContribution)}</dd></div>
          <div><dt>{t("v2site.envelopes.total")}</dt><dd aria-live="polite">{sol(face + depositFee + sendReserve + poolContribution)}</dd></div>
        </dl>
      </div>
    </div>
  );
}
