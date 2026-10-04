/**
 * The v2 latency gate of D-V19 (founder readings (a) and (b), 2026-09-27),
 * pure. One sample per flow run:
 *
 *   userMs        real user time: click to the pool tx at `confirmed` (payment),
 *                 or sending the signed deposit to `confirmed` (deposit)
 *   rpcWaitMs     the RPC-limit wait inside it: HTTP 429 answers, their backoff,
 *                 and the client's own pacing under a limit (reading (a))
 *   proveAfterClickMs  the part of the proof after the click (reading (b));
 *                 proveTotalMs, the whole proving time, is published apart
 *
 * The gate compares the median of (userMs - rpcWaitMs): payment at most 5,000
 * ms, deposit at most 1,000 ms, N at least 30 each; the real user time (median
 * and p90, wait included) is published next to it, with the RPC plan named.
 */
import { median, summarize, type Summary } from './stats.mts';

export type V2Flow = 'deposit' | 'payment-internal' | 'payment-exit' | 'payment-discreet';

export interface V2Sample {
  flow: V2Flow;
  userMs: number;
  rpcWaitMs: number;
  count429: number;
  proveAfterClickMs?: number;
  proveTotalMs?: number;
  signingMs?: number;
}

export const GATE_MS: Record<'deposit' | 'payment', number> = { deposit: 1_000, payment: 5_000 };
export const GATE_MIN_N = 30;

export interface FlowReport {
  flow: V2Flow;
  n: number;
  noWait: Summary;
  user: Summary;
  rpcWait: Summary;
  count429: number;
  proveTotal?: Summary;
  proveAfterClick?: Summary;
  /** null for the discreet send (outside the gate) */
  gate: { limitMs: number; medianNoWaitMs: number; pass: boolean; reason?: string } | null;
}

export function noWait(s: V2Sample): number {
  if (s.rpcWaitMs < 0 || s.rpcWaitMs > s.userMs) throw new Error(`sample: rpc wait ${s.rpcWaitMs} outside [0, ${s.userMs}]`);
  return s.userMs - s.rpcWaitMs;
}

export function reportFlow(flow: V2Flow, all: readonly V2Sample[]): FlowReport {
  const xs = all.filter((s) => s.flow === flow);
  if (xs.length === 0) throw new Error(`no ${flow} samples`);
  const nw = xs.map(noWait);
  const prove = xs.filter((s) => s.proveTotalMs !== undefined).map((s) => s.proveTotalMs!);
  const after = xs.filter((s) => s.proveAfterClickMs !== undefined).map((s) => s.proveAfterClickMs!);
  let gate: FlowReport['gate'] = null;
  if (flow !== 'payment-discreet') {
    const limitMs = flow === 'deposit' ? GATE_MS.deposit : GATE_MS.payment;
    const m = median(nw);
    const enough = xs.length >= GATE_MIN_N;
    gate = { limitMs, medianNoWaitMs: m, pass: enough && m <= limitMs, reason: enough ? undefined : `N = ${xs.length} < ${GATE_MIN_N}` };
  }
  return {
    flow, n: xs.length, noWait: summarize(nw), user: summarize(xs.map((s) => s.userMs)), rpcWait: summarize(xs.map((s) => s.rpcWaitMs)),
    count429: xs.reduce((a, s) => a + s.count429, 0),
    proveTotal: prove.length ? summarize(prove) : undefined, proveAfterClick: after.length ? summarize(after) : undefined, gate,
  };
}

/** Short factual lines for the gate report; the RPC plan is named on every report. */
export function reportLines(rpcPlan: string, reports: readonly FlowReport[]): string[] {
  const out = [`RPC: ${rpcPlan}`];
  for (const r of reports) {
    const g = r.gate ? `gate ${r.gate.pass ? 'PASS' : 'FAIL'} (median without the RPC-limit wait ${Math.round(r.gate.medianNoWaitMs)} ms, limit ${r.gate.limitMs} ms${r.gate.reason ? `, ${r.gate.reason}` : ''})` : 'outside the gate';
    out.push(`${r.flow}: N ${r.n}; ${g}; real user time median ${Math.round(r.user.median)} ms, p90 ${Math.round(r.user.p90)} ms; RPC-limit wait median ${Math.round(r.rpcWait.median)} ms, ${r.count429} HTTP 429`);
    if (r.proveTotal) out.push(`${r.flow}: whole proving time median ${Math.round(r.proveTotal.median)} ms (after the click ${r.proveAfterClick ? Math.round(r.proveAfterClick.median) : 'n/a'} ms)`);
  }
  return out;
}
