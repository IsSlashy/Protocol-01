"use client";

import { useEffect, useState } from "react";
import { useLocale, useT } from "@/i18n";
import { formatSol } from "@/lib/pay-v2/amount";
import { readPayFragment, type PayLink } from "@/lib/pay-v2/payLink";

/**
 * /app opened from a /pay link (founder 2026-10-07 16:10), before the wallet is connected and the keys are derived:
 * one line above the connect screen saying what is being paid, so the payer knows why they are asked to connect. It
 * reads the fragment only after hydration (the server never sees it) and leaves it in place: AppV2 reads it once the
 * wallet is in, fills Send in, then drops it from the address bar.
 */
export default function PayIntentNote() {
  const t = useT();
  const { locale } = useLocale();
  const [link, setLink] = useState<PayLink | null>(null);
  useEffect(() => setLink(readPayFragment(window.location.hash)), []);
  if (!link) return null;
  const amount = formatSol(link.amount);
  const text =
    link.kind === "address"
      ? t("v2.payPage.appAddress")
      : link.amount > 0n
        ? t("v2.payPage.appFixed").replace("{amount}", locale === "fr" ? amount.replace(".", ",") : amount)
        : t("v2.payPage.appOpen");
  return (
    <p className="mb-4 rounded-lg border border-p01-cyan/40 bg-p01-cyan/5 p-3 text-sm text-p01-text" role="status" data-testid="v2-pay-intent">
      {text}
    </p>
  );
}
