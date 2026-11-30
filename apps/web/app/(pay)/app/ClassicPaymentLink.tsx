"use client";

import { useEffect } from "react";
import { fragmentPool } from "@/lib/pay-v2/linkPool";

/**
 * Existing claim, payment request and partner links carry their data only in the fragment. Those of the previous
 * wallet open it; an envelope one (its pool byte, or ?pool=envelope: review F7, 2026-11-30) stays on this entrance,
 * whose wallet choices carry it into the envelope wallet the user picks. `go` is the navigation (replaced in tests).
 */
export default function ClassicPaymentLink({ go }: { go?: (url: string) => void }) {
  useEffect(() => {
    function openPayment() {
      const url = new URL(window.location.href);
      if (!/^#(?:claim|request|address|intent)=/.test(url.hash)) return;
      if (url.searchParams.get("pool") === "envelope" || fragmentPool(url.hash) === "envelope") return;
      url.searchParams.delete("pool");
      url.searchParams.set("wallet", "classic");
      (go ?? ((href: string) => window.location.replace(href)))(url.href);
    }
    openPayment();
    window.addEventListener("hashchange", openPayment);
    return () => window.removeEventListener("hashchange", openPayment);
    // `go` is a test seam, not a dependency
  }, []);
  return null;
}
