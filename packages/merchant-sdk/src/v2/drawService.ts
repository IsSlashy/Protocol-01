// The draw service (SPEC-DELTA-SUBSCRIPTIONS 1.5 and 3.6): reads the openings of paid
// envelopes from the license server, draws them with the collection key under the timing rules
// (random slot in [t_due + 1 day, t_due + 30 days], 24 h quiet after a landing of the same
// subscription, pairing across subscriptions in one tree, at most one draw per epoch), internal
// only, and writes its own note's secrets to the merchant's backups before each handoff.
// The collection key lives here (in the prover), never in the license server.
import {
  DEFAULT_PARAMS, buildDraw, nextDraw, type DrawCandidate, type DrawState, type EnvelopeOpening, type Felt,
  type Rng, type SubsParams, type VjsSpec,
} from '../../../pay-core/src/subs-v2/index';

export interface OpeningSource {
  paidOpenings(): Array<{ sid: string; cm: string; opening: EnvelopeOpening; idx: number; tree: number; nf: string }>;
  lastLandingBySub(): Map<string, number>;
}

/** Node prover + relayer submission of one VJS; it holds nk_D */
export interface DrawProver {
  prove(spec: VjsSpec): Promise<{ landedSlot: number }>;
}

export interface MerchantBackup {
  /** the draw's own output secrets, before the handoff (SPEC 9 backups item 1) */
  writePending(drawId: string, spec: VjsSpec): Promise<void>;
}

export interface DrawServiceConfig {
  source: OpeningSource;
  /** the drawer's own d and beta: no part of a draw's authority since decision 92 (PK = the merchant's key) */
  d_M: Felt;
  beta_M: Felt[];
  F: bigint;
  prover: DrawProver;
  backup: MerchantBackup;
  rng: Rng;
  params?: SubsParams;
}

export class DrawService {
  private readonly pending = new Map<string, DrawCandidate & { opening: EnvelopeOpening }>();
  /** drawn envelopes: the source may list them until its sync sees the nullifier; never drawn twice */
  private readonly done = new Set<string>();
  private readonly st: DrawState = { lastLanding: new Map(), lastDrawEpoch: null };
  readonly drawn: Array<{ slot: number; cms: string[]; landedSlot: number }> = [];
  private readonly p: SubsParams;

  constructor(private readonly cfg: DrawServiceConfig) {
    this.p = cfg.params ?? DEFAULT_PARAMS;
  }

  /** one tick at slot `now`: refresh the openings, make at most one draw */
  async tick(now: number): Promise<VjsSpec | null> {
    for (const o of this.cfg.source.paidOpenings()) {
      if (!this.pending.has(o.cm) && !this.done.has(o.cm)) this.pending.set(o.cm, { cm: o.cm, sub: o.sid, tDue: o.opening.tDue, tree: o.tree, opening: o.opening });
    }
    this.st.lastLanding = this.cfg.source.lastLandingBySub();
    const pick = nextDraw([...this.pending.values()], now, this.st, this.cfg.rng, this.p);
    if (!pick) return null;
    const spec = buildDraw(
      pick.map((c) => ({ kind: 'envelope' as const, opening: this.pending.get(c.cm)!.opening, branch: 'draw' as const, d: this.cfg.d_M, beta: this.cfg.beta_M, tree: c.tree })),
      this.cfg.F,
    );
    const id = pick.map((c) => c.cm).join('+');
    await this.cfg.backup.writePending(id, spec);
    const { landedSlot } = await this.cfg.prover.prove(spec);
    for (const c of pick) {
      this.pending.delete(c.cm);
      this.done.add(c.cm);
    }
    this.drawn.push({ slot: now, cms: pick.map((c) => c.cm), landedSlot });
    return spec;
  }
}
