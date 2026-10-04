/**
 * Method 3, timing (statistical): parties whose event fits the window around the
 * payment (before it, maturity respected, for senders; after it for receivers),
 * ranked by distance in time (FIFO order).
 */
export const name = 'timing';
export const kind = 'statistical';

export async function run(ctx) {
  const m = ctx.cfg.maturityS ?? 0;
  const w = ctx.cfg.timingWindowS ?? 6 * 3600;
  const dist = new Map();
  for (const p of ctx.parties.values()) {
    for (const e of p.events) {
      const d = ctx.side === 'before' ? ctx.T0 - e.time : e.time - ctx.T;
      const ok = ctx.side === 'before' ? d >= m && d <= w : d >= 0 && d <= w;
      if (ok) dist.set(p.addr, Math.min(dist.get(p.addr) ?? Infinity, d));
    }
  }
  const order = [...dist].sort((a, b) => a[1] - b[1]).map(([a]) => a);
  return { hits: [], consistent: new Set(dist.keys()), order, tried: `window ${w} s, maturity ${m} s, side ${ctx.side}` };
}
