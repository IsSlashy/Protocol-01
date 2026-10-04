/**
 * The treasury's note inventory across the v1 pools it serves (founder 2026-10-04 point 3: the older-note
 * exchange is replicated for the 0.1, 1 and 10 SOL pools, and each denomination exchanges only notes of its
 * own pool).
 *
 * P01_TREASURY_NOTE_DENOMINATION: one value ("1") or a comma list ("0.1,1,10"); the first is the default.
 * P01_TREASURY_NOTE_LEAVES: a plain list ("23,24" or "83-200") applies to the FIRST denomination only, so a
 * single-pool deployment reads exactly as before; per pool: "0.1=1-5;1=83-200;10=0-2".
 * A minted claim records the denomination it was sold for: `payment:<sig>` (the default denomination, the
 * legacy shape) or `payment:<sig>|d=<denomination>`. A claim buys a note of its own denomination only.
 */

/** The denominations this deployment's treasury serves, the default first; `fallback` when unset. */
export function inventoryDenominations(fallback: number): number[] {
  const out: number[] = [];
  for (const piece of (process.env.P01_TREASURY_NOTE_DENOMINATION ?? '').split(',')) {
    const s = piece.trim();
    if (s.length === 0) continue;
    const n = Number(s);
    if (Number.isFinite(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out.length ? out : [fallback];
}

/** The denomination a request names, checked against the served list; the default when it names none; null when not served. */
export function pickInventoryDenomination(requested: unknown, fallback: number): number | null {
  const list = inventoryDenominations(fallback);
  if (requested === undefined || requested === null || requested === '') return list[0];
  const n = Number(requested);
  return Number.isFinite(n) && list.includes(n) ? n : null;
}

/** The leaf spec of one denomination out of P01_TREASURY_NOTE_LEAVES (see above). */
export function leavesSpecFor(denomination: number, fallback: number): string {
  const raw = process.env.P01_TREASURY_NOTE_LEAVES ?? '';
  const list = inventoryDenominations(fallback);
  if (!raw.includes('=')) return denomination === list[0] ? raw : '';
  for (const part of raw.split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    const d = Number(part.slice(0, at).trim());
    if (Number.isFinite(d) && d === denomination) return part.slice(at + 1);
  }
  return '';
}

/** What follows `payment:<sig>` under `claim-minted:<code>`: nothing for the default denomination (the legacy shape). */
export function mintedDenominationSuffix(denomination: number, fallback: number): string {
  return denomination === inventoryDenominations(fallback)[0] ? '' : `|d=${denomination}`;
}

/** The denomination a minted claim was sold for (a value without `|d=` is the default denomination). */
export function mintedClaimDenomination(minted: string, fallback: number): number {
  const m = /\|d=([0-9.]+)$/.exec(minted);
  if (m) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return inventoryDenominations(fallback)[0];
}
