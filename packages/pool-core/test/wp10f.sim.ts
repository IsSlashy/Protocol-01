/**
 * WP10f item 3 (founder points 75 to 77) and point 84: a crowd simulation of the exit-crowd rule, with or without the
 * time limit after the click. Test support only (no I/O). Every payee follows the same wallet rule.
 */

export function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HOUR = 3_600;

interface Ex { id: number; rule: boolean; tR: number; earliest: number; target: number; cap?: number; amount: number; at: number; seen: number }

export interface ExitCaseOpts {
  others: number; min: number; spread: number; seed: number; spreadSeconds?: number; shiftBps?: number;
  /** point 84: a payee's exit leaves at the latest this long after its earliest moment, drawn uniformly per exit */
  capSeconds?: [number, number];
}

/**
 * The WP10e forensic case with the exit crowd rule: the target receives X at t0 = 12 h and withdraws it at once (the
 * L3 case); `others` other users exit in the same 48 h: half are payees who received at a uniform moment of the first
 * 36 h and withdraw at once under the same wallet rules, half withdraw their own deposits at a uniform moment of the
 * 48 h (no received payment: no crowd rule). Wallet rules: the first part leaves at a uniform moment of the next
 * spreadSeconds (EXIT_SPREAD_SECONDS for the parts of exitDiluted, 0 for a plain withdrawal), the total is shifted
 * within shiftBps of the asked amount (EXIT_SHIFT_BPS), and (under test) a payee's exit leaves only once `target` =
 * min + U{0..spread} exits to other wallets landed since its payment was received, or (point 84, capSeconds) once its
 * time limit passed, then at a random slot of its discreet window.
 */
export function exitCase(o: ExitCaseOpts) {
  const r = prng(o.seed);
  const spreadS = o.spreadSeconds ?? 2 * HOUR;
  const bps = o.shiftBps ?? 10_000;
  const X = 0.1234;
  const xs: Ex[] = [];
  const payee = (tR: number, want: number) => {
    const x: Ex = { id: xs.length, rule: true, tR, earliest: tR + spreadS * r(), target: o.min + Math.floor(r() * (o.spread + 1)), amount: want * (1 + (bps / 10_000) * (2 * r() - 1)), at: Infinity, seen: 0 };
    if (o.capSeconds) x.cap = o.capSeconds[0] + r() * (o.capSeconds[1] - o.capSeconds[0]);
    xs.push(x);
  };
  payee(12 * HOUR, X);
  for (let u = 0; u < o.others; u++) {
    const want = 10 ** (-1.7 + 2 * r());
    if (u % 2 === 0) payee(36 * HOUR * r(), want);
    else { const t = 48 * HOUR * r(); xs.push({ id: xs.length, rule: false, tR: t, earliest: t, target: 0, amount: want, at: Infinity, seen: 0 }); }
  }
  // chronological: the next landing is the exit that can leave first: a ready one (seen >= target) at its earliest
  // moment or the previous landing, or one past its time limit (point 84) whatever it saw; ties go to the earliest
  let last = 0;
  for (;;) {
    let best: Ex | null = null;
    let bestT = Infinity;
    for (const x of xs) {
      if (x.at !== Infinity) continue;
      const t = x.seen >= x.target ? Math.max(x.earliest, last) : x.cap !== undefined ? Math.max(x.earliest + x.cap, last) : Infinity;
      if (t < bestT || (t === bestT && best !== null && x.earliest < best.earliest)) { best = x; bestT = t; }
    }
    if (!best) break;
    const at = bestT + (best.rule ? 60 * r() + 300 * r() : 0);
    best.at = at;
    last = bestT;
    for (const x of xs) if (x.at === Infinity && x.tR < at) x.seen++;
  }
  return { xs, target: xs[0], X };
}

export function exitMeasure(others: number, min: number, spread: number, N = 300, o: { capSeconds?: [number, number]; spreadSeconds?: number } = {}) {
  const st = { trials: 0, e1: 0, e2h: 0, eBand: 0, eBandAmount: 0, blindChance: 0, bandChance: 0, waitMeanH: 0, waitMedianH: 0, waitP90H: 0, neverPct: 0 };
  const waits: number[] = [];
  let never = 0;
  for (let s = 1; s <= N; s++) {
    const { xs, target: x, X } = exitCase({ others, min, spread, seed: 7_000 * others + s, ...o });
    if (x.at === Infinity) { never++; continue; }
    const t0 = x.tR;
    waits.push((x.at - t0) / HOUR);
    const after = xs.filter((y) => y.at > t0 && y.at !== Infinity).sort((a, b) => a.at - b.at);
    const pick = (ys: Ex[]) => (ys.length && ys.includes(x) ? 1 / ys.length : 0);
    st.trials++;
    // e1: the first exit after the payment
    st.e1 += after[0] === x ? 1 : 0;
    // e2h: a uniform pick among the exits of the old rule's window [t0 + 300 s, t0 + 2 h + 900 s] (WP10e a3, time part)
    st.e2h += pick(after.filter((y) => y.at >= t0 + 300 && y.at <= t0 + 2 * HOUR + 900));
    // eBand (rule-aware, time only): a uniform pick among the exits with min to min + spread other exits before them since t0
    const band = after.filter((_, k) => k >= min && k <= min + spread);
    st.eBand += pick(band);
    // eBandAmount: the band and the shifted-amount range of the paid amount ([0, 2X] at 100 %)
    st.eBandAmount += pick(band.filter((y) => y.amount <= 2 * X + 1e-4));
    st.blindChance += 1 / after.length;
    st.bandChance += band.length ? 1 / band.length : 0;
  }
  waits.sort((a, b) => a - b);
  st.waitMeanH = waits.reduce((a, b) => a + b, 0) / waits.length;
  st.waitMedianH = waits[Math.floor(waits.length / 2)];
  st.waitP90H = waits[Math.floor(waits.length * 0.9)];
  st.neverPct = (100 * never) / N;
  return st;
}
