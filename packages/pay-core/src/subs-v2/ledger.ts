// The ledger of SPEC-DELTA-SUBSCRIPTIONS 1.7: the license server runs it and the wallet
// replays it with the slots of the signed receipts (I6). Pure, slots as numbers.
export type SubState = 'ACTIVE' | 'PAUSED' | 'STOPPED';

export interface Terms {
  /** period, slots */
  T: number;
  /** confirmation grace, slots */
  G_c: number;
  /** retention of kept time after a stop, slots */
  R_ret: number;
}

/** Positive controls of M22 / env-03 part 2: each one breaks one rule (tests only). */
export interface LedgerControls {
  creditAtLanding?: boolean;
  graceWithoutContinuity?: boolean;
  noTokenCharge?: boolean;
  resumeIgnoresTokens?: boolean;
}

interface Run {
  anchor: number | null;
  startMin: number | null;
}

export interface EnvRow {
  run: number;
  m: number;
  tDue: number;
  cm: string;
  decided: boolean;
  paid: boolean;
  graceServed: number;
}

export interface LedgerView {
  state: SubState;
  run: number;
  anchor: number | null;
  startMin: number | null;
  placedEnd: number | null;
  kept: number;
  bank: number;
  dropped: number;
  eTok: number;
}

export class SubLedger {
  state: SubState = 'ACTIVE';
  run = -1;
  readonly runs: Run[] = [];
  readonly rows = new Map<string, EnvRow>();
  placed: Array<[number, number]> = [];
  kept = 0;
  bank = 0;
  dropped = 0;
  eTok = 0;
  tStop = 0;
  /** grace slots served for envelopes that then turned out unpaid (I3) */
  freeGrace = 0;
  private readonly credited = new Set<string>();
  private readonly landedAt = new Map<string, number>();
  private readonly takenBackAt = new Map<string, number>();

  constructor(readonly terms: Terms, private readonly c: LedgerControls = {}) {}

  register(t: number): void {
    this.state = 'ACTIVE';
    this.newRun(0, t);
  }

  private newRun(time: number, x: number): void {
    this.run = this.runs.length;
    if (time > 0) {
      this.place(x, x + time);
      this.runs.push({ anchor: x + time, startMin: null });
    } else {
      this.runs.push({ anchor: null, startMin: x });
    }
  }

  private place(s: number, e: number): void {
    if (e > s) this.placed.push([s, e]);
  }

  placedEnd(): number | null {
    let end: number | null = null;
    for (const [, e] of this.placed) if (end === null || e > end) end = e;
    return end;
  }

  placedTotal(): number {
    return this.placed.reduce((acc, [s, e]) => acc + (e - s), 0);
  }

  paidCount(): number {
    let n = 0;
    for (const r of this.rows.values()) if (r.paid) n++;
    return n;
  }

  /** an envelope opening: refused for an unknown run, a duplicate commitment or m < 0 */
  addEnvelope(e: { run: number; m: number; tDue: number; cm: string }): boolean {
    if (e.run < 0 || e.run >= this.runs.length || e.m < 0 || this.rows.has(e.cm)) return false;
    this.rows.set(e.cm, { ...e, decided: false, paid: false, graceServed: 0 });
    return true;
  }

  landed(cm: string, slot: number): void {
    if (!this.landedAt.has(cm)) this.landedAt.set(cm, slot);
  }

  /** the envelope's nullifier landed at `slot` (a take-back when slot < t_due, a draw after) */
  spent(cm: string, slot: number): void {
    if (!this.takenBackAt.has(cm)) this.takenBackAt.set(cm, slot);
  }

  private valid(r: EnvRow, landing: number): boolean {
    const run = this.runs[r.run];
    if (run.anchor !== null) return r.tDue === run.anchor + r.m * this.terms.T;
    if (r.m !== 0 || run.startMin === null) return false;
    if (run.startMin <= r.tDue && r.tDue <= landing) {
      run.anchor = r.tDue;
      return true;
    }
    return false;
  }

  /** decide every month the sync has passed; `frontier` = the last slot synced */
  advance(frontier: number): void {
    const open = [...this.rows.values()].filter((r) => !r.decided).sort((a, b) => a.tDue - b.tDue || a.m - b.m);
    for (const r of open) {
      const l = this.landedAt.get(r.cm);
      if (l === undefined || l > frontier) continue;
      const tb = this.takenBackAt.get(r.cm);
      const takenBefore = tb !== undefined && tb <= frontier && tb < r.tDue;
      if (this.c.creditAtLanding) {
        this.decide(r, this.valid(r, l) && !takenBefore);
      } else if (l >= r.tDue) {
        this.decide(r, this.valid(r, l));
      } else if (frontier >= r.tDue) {
        this.decide(r, this.valid(r, l) && !takenBefore);
      }
    }
  }

  private decide(r: EnvRow, paid: boolean): void {
    r.decided = true;
    r.paid = paid;
    const T = this.terms.T;
    if (!paid) {
      this.freeGrace += r.graceServed;
      return;
    }
    const key = `${r.run}:${r.m}`;
    if (this.state === 'ACTIVE' && r.run === this.run && !this.credited.has(key)) {
      this.credited.add(key);
      this.place(r.tDue, r.tDue + T);
    } else if (this.state !== 'ACTIVE' && !this.credited.has(key)) {
      this.credited.add(key);
      this.place(r.tDue, r.tDue + r.graceServed);
      this.kept += T - r.graceServed;
    } else {
      this.bank += T;
    }
  }

  private graceRow(t: number): EnvRow | null {
    const end = this.placedEnd();
    for (const r of this.rows.values()) {
      if (r.decided || r.run !== this.run || !this.landedAt.has(r.cm) || this.takenBackAt.has(r.cm)) continue;
      const run = this.runs[r.run];
      if (run.anchor === null || r.tDue !== run.anchor + r.m * this.terms.T) continue;
      if (!this.c.graceWithoutContinuity && r.tDue !== end) continue;
      if (t >= r.tDue && t < r.tDue + this.terms.G_c) return r;
    }
    return null;
  }

  private placedRunEnd(t: number): number | null {
    const iv = [...this.placed].sort((a, b) => a[0] - b[0]);
    let end: number | null = null;
    for (const [s, e] of iv) {
      if (end === null) {
        if (t >= s && t < e) end = e;
      } else if (s <= end) end = Math.max(end, e);
    }
    return end;
  }

  keyValid(t: number): boolean {
    if (this.state !== 'ACTIVE') return false;
    return this.placedRunEnd(t) !== null || this.graceRow(t) !== null;
  }

  /** an access token at slot t: its expiry, or null when the key is not valid */
  token(t: number, ttl: number): number | null {
    if (this.state !== 'ACTIVE') return null;
    const end = this.placedRunEnd(t);
    const g = end === null ? this.graceRow(t) : null;
    if (end === null && g === null) return null;
    const exp = Math.min(t + ttl, end ?? g!.tDue + this.terms.G_c);
    this.eTok = Math.max(this.eTok, exp);
    return exp;
  }

  /** x of a control message: max(t, e_tok), or the receipt's x in the wallet's replay */
  xOf(t: number, kind: 'pause' | 'resume'): number {
    if (kind === 'pause' && this.c.noTokenCharge) return t;
    if (kind === 'resume' && this.c.resumeIgnoresTokens) return t;
    return Math.max(t, this.eTok);
  }

  pauseOrStop(t: number, stop: boolean, xGiven?: number): number {
    if (this.state !== 'ACTIVE') throw new Error('ledger: not active');
    const x = xGiven ?? this.xOf(t, 'pause');
    const g = this.graceRow(t);
    if (g && x > g.tDue) g.graceServed = Math.min(x, g.tDue + this.terms.G_c) - g.tDue;
    let after = 0;
    const kept: Array<[number, number]> = [];
    for (const [s, e] of this.placed) {
      after += Math.max(0, e - Math.max(s, x));
      if (Math.min(e, x) > s) kept.push([s, Math.min(e, x)]);
    }
    this.placed = kept;
    this.kept = after + this.bank;
    this.bank = 0;
    this.state = stop ? 'STOPPED' : 'PAUSED';
    if (stop) this.tStop = t;
    return x;
  }

  resume(t: number, xGiven?: number): number {
    if (this.state === 'STOPPED') {
      if (t > this.tStop + this.terms.R_ret) throw new Error('ledger: retention passed');
    } else if (this.state !== 'PAUSED') throw new Error('ledger: not paused');
    const x = xGiven ?? this.xOf(t, 'resume');
    const kept = this.kept;
    this.kept = 0;
    this.state = 'ACTIVE';
    this.newRun(kept, x);
    return x;
  }

  restart(t: number, xGiven?: number): number {
    const end = this.placedEnd();
    if (this.state !== 'ACTIVE' || (end !== null && t < end) || this.keyValid(t)) throw new Error('ledger: restart refused');
    const x = xGiven ?? Math.max(t, this.eTok);
    const bank = this.bank;
    this.bank = 0;
    this.newRun(bank, x);
    return x;
  }

  dropAfterRetention(t: number): void {
    if (this.state === 'STOPPED' && t > this.tStop + this.terms.R_ret) {
      this.dropped += this.kept;
      this.kept = 0;
    }
  }

  view(): LedgerView {
    const run = this.runs[this.run];
    return {
      state: this.state,
      run: this.run,
      anchor: run?.anchor ?? null,
      startMin: run?.startMin ?? null,
      placedEnd: this.placedEnd(),
      kept: this.kept,
      bank: this.bank,
      dropped: this.dropped,
      eTok: this.eTok,
    };
  }

  /** I7: T x paid = placed + kept + bank + dropped */
  valueHolds(): boolean {
    return this.terms.T * this.paidCount() === this.placedTotal() + this.kept + this.bank + this.dropped;
  }
}
