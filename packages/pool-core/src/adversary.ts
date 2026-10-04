/**
 * Independent RECEIVER attackers (principal goal (d), the M4 heuristic suite):
 * given exactly what a receiver sees (the amount, the landing second, the tree,
 * and the public pool data every observer can bulk-download), each attacker
 * produces candidate sets of funding addresses. An attacker wins on a case when
 * one of its sets has fewer than 20 addresses and contains a sender address.
 *
 * Written apart from guard.ts on purpose (no shared helper): brute force over
 * windows, subsets and combinations, so a bug in the guard cannot hide itself.
 */
import type { PoolParams } from './constants.js';

export interface ViewDeposit { address: string; door: bigint; time: number; g: number }

export interface ReceiverView {
  amount: bigint;
  landingTime: number;
  g: number;
  kind: 'internal' | 'exit' | 'v1';
  poolDeposits: ViewDeposit[];
  params: PoolParams;
}

export interface CandidateSet { attacker: string; addresses: string[] }

const WINDOWS = [600, 1_800, 3_600, 3 * 3_600, 6 * 3_600, 86_400, 3 * 86_400, 7 * 86_400];
const SPANS = [60, 180, 600, 1_800, 3_600, 6 * 3_600, 86_400];

function smallestCover(x: bigint, doors: readonly bigint[]): bigint | null {
  const sums: bigint[] = [];
  for (const a of doors) {
    sums.push(a);
    for (const b of doors) sums.push(a + b);
  }
  const ok = sums.filter((s) => s >= x).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return ok.length ? ok[0] : null;
}

const coverCache = new WeakMap<ReceiverView, bigint | null>();
function telling(sum: bigint, v: ReceiverView): boolean {
  const need = v.amount + v.params.F;
  let c = coverCache.get(v);
  if (c === undefined) { c = smallestCover(need, v.params.doors); coverCache.set(v, c); }
  return sum === c || (sum >= need && sum - need < v.params.V_min);
}

export function attackReceiverView(v: ReceiverView): CandidateSet[] {
  const T = v.landingTime;
  const m = v.params.maturitySeconds;
  const deps = v.poolDeposits.filter((d) => d.g === v.g && d.time <= T - m);
  const out: CandidateSet[] = [];

  // A1 recency: the 19 most recent distinct funders before the landing
  const latest = new Map<string, number>();
  for (const d of deps) latest.set(d.address, Math.max(latest.get(d.address) ?? -Infinity, d.time));
  const ranked = [...latest.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]);
  out.push({ attacker: 'recency-top19', addresses: ranked.slice(0, 19) });

  for (const w of WINDOWS) {
    const inW = deps.filter((d) => d.time >= T - w);
    // A2 window: everyone who funded within w before the landing
    out.push({ attacker: `window-${w}`, addresses: [...new Set(inW.map((d) => d.address))] });

    // A3 per-address subset sum (brute force over each address's deposits, up to 14)
    const by = new Map<string, bigint[]>();
    for (const d of inW) by.set(d.address, [...(by.get(d.address) ?? []), d.door]);
    const a3: string[] = [];
    for (const [addr, ds] of by) {
      const xs = ds.slice(0, 14);
      let hit = false;
      for (let mask = 1; mask < 1 << xs.length && !hit; mask++) {
        let s = 0n;
        for (let i = 0; i < xs.length; i++) if (mask & (1 << i)) s += xs[i];
        if (telling(s, v)) hit = true;
      }
      if (hit) a3.push(addr);
    }
    out.push({ attacker: `subset-${w}`, addresses: a3 });

    // A4 cross-address pairs and triples close in time (exchange hot wallet pattern);
    // the third piece is looked up by door value (doors are a small fixed set)
    const sorted = [...inW].sort((a, b) => a.time - b.time);
    const byDoor = new Map<bigint, number[]>();
    sorted.forEach((d, i) => byDoor.set(d.door, [...(byDoor.get(d.door) ?? []), i]));
    const doorVals = [...byDoor.keys()];
    for (const span of SPANS) {
      if (span > w) continue;
      const pairs = new Set<string>();
      const triples = new Set<string>();
      for (let i = 0; i < sorted.length; i++)
        for (let j = i + 1; j < sorted.length && sorted[j].time - sorted[i].time <= span; j++) {
          const s2 = sorted[i].door + sorted[j].door;
          if (telling(s2, v)) { pairs.add(sorted[i].address); pairs.add(sorted[j].address); }
          for (const dv of doorVals) {
            if (!telling(s2 + dv, v)) continue;
            for (const k of byDoor.get(dv)!) {
              if (k <= j || sorted[k].time - sorted[i].time > span) continue;
              triples.add(sorted[i].address); triples.add(sorted[j].address); triples.add(sorted[k].address);
            }
          }
        }
      out.push({ attacker: `pairs-${w}-${span}`, addresses: [...pairs] });
      out.push({ attacker: `triples-${w}-${span}`, addresses: [...triples] });
    }
  }
  return out;
}
