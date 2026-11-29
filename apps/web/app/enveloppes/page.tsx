import type { Metadata } from "next";
import StyxShell from "../_styx/StyxShell";
import { getServerT } from "@/i18n/server";
import { depositReceipt, paymentReceipt, poolConfig } from "./receipts";

export const metadata: Metadata = { title: "Styx · Fixed envelopes · Solana devnet" };

export default async function EnvelopesPage() {
  const t = await getServerT();
  return (
    <StyxShell>
      <article className="styx-container-narrow styx-hero space-y-10">
        <header className="space-y-3">
          <p className="styx-overline">{t("v2site.hero.measured")}</p>
          <h1 className="styx-h2">{t("v2site.hero.beta")}</h1>
          <p className="styx-lede">{t("v2site.hero.availability")}</p>
        </header>
        <section aria-labelledby="receipt" className="space-y-4">
          <h2 id="receipt" className="styx-h3">{t("v2site.hero.outcome")}</h2>
          <p>{t("v2site.hero.details")}</p>
          <dl>
            {(["first", "second", "third"] as const).map(step => (
              <div key={step} className="styx-row flex-wrap">
                <dt>{t(`v2site.hero.${step}`)}</dt>
                <span className="styx-row-leader" aria-hidden="true" />
                <dd className="styx-row-value">{t(`v2site.hero.${step}Time`)}</dd>
              </div>
            ))}
          </dl>
          <p>{t("v2site.hero.limits")}</p>
          <div className="styx-btn-row">
            <a className="styx-btn" href={paymentReceipt}>{t("v2site.hero.receipt")}</a>
            <a className="styx-btn-ghost" href={depositReceipt}>{t("v2site.hero.deposit")}</a>
          </div>
        </section>
        <section aria-labelledby="funding" className="space-y-3">
          <h2 id="funding" className="styx-h3">{t("v2site.hero.funding")}</h2>
          <ul className="flex flex-wrap gap-2">
            {[1, 2, 3, 4, 5, 10, 20, 50, 100].map(sol => <li className="styx-chip" key={sol}>{sol} SOL</li>)}
          </ul>
          <a className="styx-link" href={poolConfig}>{t("v2site.hero.pool")}</a>
        </section>
        <a className="styx-btn-ghost" href="/app">{t("v2site.hero.classic")}</a>
      </article>
    </StyxShell>
  );
}
