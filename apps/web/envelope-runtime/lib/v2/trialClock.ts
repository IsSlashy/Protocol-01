// Used only on the isolated devnet checkout, in an explicitly labelled loopback tab.
export function trialMark(event: string, value?: string) {
  if (process.env.NEXT_PUBLIC_STYX_TRIAL_CLOCK !== "1" || process.env.NODE_ENV !== "development" || typeof window === "undefined" || window.location.origin !== "http://127.0.0.1:4391") return;
  try {
    const role = new URLSearchParams(window.location.search).get("essai");
    if (role !== "A" && role !== "B") return;
    const key = "styx-devnet-clock-" + role;
    const entries = JSON.parse(sessionStorage.getItem(key) || "[]") as { at: number; event: string; value?: string }[];
    const item = { at: Date.now(), event, value };
    entries.push(item);
    sessionStorage.setItem(key, JSON.stringify(entries.slice(-250)));
    void fetch("/api/devnet-clock", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({role, ...item}), keepalive: true,
    }).catch(() => {});
  } catch { /* Timing must never affect a payment. */ }
}
