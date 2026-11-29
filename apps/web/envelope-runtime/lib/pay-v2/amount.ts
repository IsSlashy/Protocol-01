import { decodeStatic } from "@protocol-01/pool-core/envelope";
import { PublicKey } from "@solana/web3.js";
import type { Payee } from "@/envelope-runtime/lib/pay-v2/core";
import { payLinkFromUrl } from "@/envelope-runtime/lib/pay-v2/payLink";

/**
 * The free amount of the classic screens with v2 on (founder 2026-10-04, point 4): any amount the user types, up to
 * the 10 SOL note cap (D-V6) and up to the private balance with the fee, checked on every keystroke, before any proof.
 */

export const LAMPORTS_PER_SOL = 1_000_000_000n;
/** The note cap C_note (D-V6), the most one payment carries. */
export const NOTE_CAP_LAMPORTS = 10n * LAMPORTS_PER_SOL;
/** The 0.0001 SOL grid of a payout to a public address (D-V7). */
export const EXIT_GRID_LAMPORTS = 100_000n;
/** A payment request is 233 bytes, written as 311 base64url characters (pool-core notes.ts encodeRequest). */
const REQUEST_RAW_BYTES = 233;
const REQUEST_AMOUNT_AT = 217;

export type AmountRefusal = "empty" | "format" | "precision" | "zero" | "overCap" | "overBalance" | "belowMin" | "grid";
export type AmountCheck = { ok: true; lamports: bigint } | { ok: false; reason: AmountRefusal };

/** SOL text to lamports, exactly: digits with at most one point and nine decimals. */
export function toLamports(text: string): bigint | "format" | "precision" {
  const s = text.trim();
  if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) return "format";
  const [whole, frac = ""] = s.split(".");
  if (frac.length > 9) return "precision";
  return BigInt(whole || "0") * LAMPORTS_PER_SOL + BigInt((frac + "000000000").slice(0, 9));
}

export function checkFreeAmount(
  text: string,
  ctx: { spendable: bigint | null; fee: bigint; min: bigint; grid?: bigint; cap?: bigint },
): AmountCheck {
  if (!text.trim()) return { ok: false, reason: "empty" };
  const v = toLamports(text);
  if (typeof v === "string") return { ok: false, reason: v };
  if (v === 0n) return { ok: false, reason: "zero" };
  if (v > (ctx.cap ?? NOTE_CAP_LAMPORTS)) return { ok: false, reason: "overCap" };
  if (ctx.spendable !== null && v + ctx.fee > ctx.spendable) return { ok: false, reason: "overBalance" };
  if (v < ctx.min) return { ok: false, reason: "belowMin" };
  if (ctx.grid && v % ctx.grid !== 0n) return { ok: false, reason: "grid" };
  return { ok: true, lamports: v };
}

/** A Solana address (a payout to a public address), a Styx request or a Styx address (raw or as its https link), or null. */
export function parseRecipient(text: string): Payee | null {
  const s = text.trim();
  if (!s) return null;
  // a clickable /pay link (founder 2026-10-07 16:10), read with the core's decoders
  const link = payLinkFromUrl(s);
  if (link) return link.kind === "request" ? { kind: "request", text: link.text } : { kind: "static", text: link.text };
  if (/^[A-Za-z0-9_-]{311}$/.test(s) && decode(s)?.length === REQUEST_RAW_BYTES) return { kind: "request", text: s };
  // a Styx address (founder 2026-10-07): the core's own decoder checks its version and length
  if (/^[A-Za-z0-9_-]{1600,1700}$/.test(s)) {
    try {
      decodeStatic(s);
      return { kind: "static", text: s };
    } catch {
      return null;
    }
  }
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) {
    try {
      return { kind: "address", address: new PublicKey(s).toBase58() };
    } catch {
      return null;
    }
  }
  return null;
}

/** The amount a request names, in lamports; 0 for an open request. */
export function requestAmount(text: string): bigint {
  const raw = decode(text.trim());
  if (!raw || raw.length !== REQUEST_RAW_BYTES) return 0n;
  return new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getBigUint64(REQUEST_AMOUNT_AT, true);
}

function decode(s: string): Uint8Array | null {
  try {
    const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** A top-up in the pool's doors (0.005 to 5 SOL, 1-2-5), largest first; null when no sum of doors reaches it. */
export function splitIntoDoors(target: bigint, doors: readonly bigint[]): bigint[] | null {
  const sorted = [...doors].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
  const out: bigint[] = [];
  let left = target;
  for (const d of sorted) {
    while (left >= d) {
      out.push(d);
      left -= d;
    }
  }
  return left === 0n && out.length > 0 ? out : null;
}

/** Lamports as SOL text, no trailing zeros. */
export function formatSol(lamports: bigint): string {
  const whole = lamports / LAMPORTS_PER_SOL;
  const frac = (lamports % LAMPORTS_PER_SOL).toString().padStart(9, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}
