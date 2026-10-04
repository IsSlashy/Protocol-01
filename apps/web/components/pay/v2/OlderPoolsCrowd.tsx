"use client";

import { useEffect, useState } from "react";
import { useT } from "@/i18n";

type PoolRow = { token: string; denomination: number; noteCount: number };
type Snapshot = { live?: boolean; pools: PoolRow[] };

/** The older-note pools of founder point 3, each shown apart: anonymity sets never add across denominations. */
export const OLDER_POOLS = [0.1, 1, 10] as const;

async function fetchMetrics(): Promise<Snapshot> {
  const res = await fetch("/api/metrics", { cache: "no-store" });
  if (!res.ok) throw new Error(String(res.status));
  return (await res.json()) as Snapshot;
}

/**
 * The limits panel's older-note block with the v2 switch on (verifier item 6): the notes held in each of the 0.1, 1
 * and 10 SOL pools, read from the public pool accounts (/api/metrics). Never a sum, never one pool's count for
 * another; no reading (failed or fallback snapshot) says so.
 */
export default function OlderPoolsCrowd({ load = fetchMetrics }: { load?: () => Promise<Snapshot> }) {
  const t = useT();
  const [counts, setCounts] = useState<Map<number, number> | null>(null);

  useEffect(() => {
    let live = true;
    load()
      .then((m) => {
        const map = new Map<number, number>();
        if (m.live !== false) {
          for (const d of OLDER_POOLS) {
            const row = m.pools.find((p) => p.token === "SOL" && p.denomination === d);
            if (row) map.set(d, row.noteCount);
          }
        }
        if (live) setCounts(map);
      })
      .catch(() => live && setCounts(new Map()));
    return () => {
      live = false;
    };
  }, [load]);

  return (
    <div className="styx-app-limit-rows" data-testid="v2-older-pools">
      <p className="styx-app-limit-body">{t("v2.page.olderPoolsTitle")}</p>
      {OLDER_POOLS.map((d) => {
        const n = counts?.get(d);
        return (
          <div key={d} className="styx-row">
            <span className="styx-row-key">{t("v2.page.olderPoolsRow").replace("{amount}", String(d))}</span>
            <span className="styx-row-leader" />
            <span className="styx-row-value">{n === undefined ? (counts ? t("v2.page.olderPoolsNa") : "…") : t("v2.page.olderPoolsCount").replace("{count}", String(n))}</span>
          </div>
        );
      })}
      <p className="styx-app-limit-body">{t("v2.page.olderPoolsNote")}</p>
    </div>
  );
}
