/**
 * The SDK frame's way out when the partner's page keeps it from paying (team lead 2026-10-17: never stuck in silence).
 * When the browser says the frame is fully in view yet not visible as drawn, the frame offers the same payment on
 * styx.cash, in a new tab of its own: /app#intent=link&amount=0.3 (a claim link of 0.3 SOL) or
 * /app#intent=send&amount=0.3&to=<Styx address or request>. All of it after the "#": no server, log or Referer gets it,
 * and the partner's page never sees it (the link is in the frame). /app opens Send filled in; the user confirms there,
 * from their own Styx balance on styx.cash.
 */

export type PaymentIntent = { mode: "link"; amount: string } | { mode: "send"; amount: string; to: string };

/** an amount as the SDK's requests carry it (lib/embed/protocol.ts AMOUNT), above zero */
const AMOUNT = /^(?:0|[1-9][0-9]?)(?:\.[0-9]{1,9})?$/;
/** a Styx payment request (311) or a Styx address (1,600 to 1,700), base64url (lib/pay-v2/amount.ts parseRecipient) */
const TO = /^(?:[A-Za-z0-9_-]{311}|[A-Za-z0-9_-]{1600,1700})$/;

export function intentUrl(origin: string, i: PaymentIntent): string {
  const tail = i.mode === "send" ? `&to=${i.to}` : "";
  return `${origin}/app#intent=${i.mode}&amount=${i.amount}${tail}`;
}

/** /app's side: the intent in its fragment, in the exact shape; null for anything else. */
export function readIntentFragment(hash: string): PaymentIntent | null {
  const m = /^#intent=(link|send)&amount=([0-9.]{1,12})(?:&to=([A-Za-z0-9_-]+))?$/.exec(hash);
  if (!m || !AMOUNT.test(m[2]) || !/[1-9]/.test(m[2])) return null;
  if (m[1] === "link") return m[3] === undefined ? { mode: "link", amount: m[2] } : null;
  return m[3] !== undefined && TO.test(m[3]) ? { mode: "send", amount: m[2], to: m[3] } : null;
}
