"use client";

import { useEffect } from "react";

/** Existing claim, payment request and partner links carry their data only in the fragment. */
export default function ClassicPaymentLink() {
  useEffect(() => {
    function openPayment() {
      const url = new URL(window.location.href);
      if (!/^#(?:claim|request|address|intent)=/.test(url.hash)) return;
      url.searchParams.set("wallet", "classic");
      window.location.replace(url.href);
    }
    openPayment();
    window.addEventListener("hashchange", openPayment);
    return () => window.removeEventListener("hashchange", openPayment);
  }, []);
  return null;
}
