// The v2 license server (SPEC-DELTA-SUBSCRIPTIONS section 3): offer, register, envelope,
// control (commit, reveal, skip), status, key. It holds the openings and the ledger of 1.7;
// never K, a_r, the control seed, the collection key or any blind.
import {
  ServerChains, SubLedger, aRhash, b3hex, bytesToHex, envelopeNf, hexToBytes, offerHash, openOpening,
  openingFromMessage, signReceipt, type Action, type CommitBody, type ControlBody, type D4, type EnvelopeBody,
  type EnvelopeOpening, type Receipt, type RegistrationBody, type SignedOffer,
} from '../../../pay-core/src/subs-v2/index';

export interface ServerStorage {
  /** durable storage and the merchant's backups; must resolve before the envelope receipt */
  writeOpening(sid: string, cm: string, opening: EnvelopeOpening): Promise<void>;
}

export interface LicenseServerConfig {
  offer: SignedOffer;
  receiptSk: Uint8Array;
  xwingSk: Uint8Array;
  /** the pool asset index a_pool */
  a: bigint;
  storage: ServerStorage;
  /** the server's current confirmed slot */
  now(): number;
  tokenTtl?: number;
}

interface Sub {
  sid: string;
  bK: string;
  bAr: string;
  chains: ServerChains;
  ledger: SubLedger;
  openings: Map<string, { opening: EnvelopeOpening; idx?: number; g?: number; nf?: string }>;
  receipts: Array<Receipt<unknown>>;
}

export type Err = { error: string };
const err = (e: string): Err => ({ error: e });

export class LicenseServer {
  private readonly subs = new Map<string, Sub>();
  private readonly byK = new Map<string, string>();
  private readonly byCm = new Map<string, Sub>();
  private readonly byNf = new Map<string, { sub: Sub; cm: string }>();
  private readonly landedCm = new Map<string, { slot: number; idx: number; g: number; era: number }>();
  private readonly nfSlot = new Map<string, number>();
  frontier = 0;
  private readonly oM: D4;

  constructor(private readonly cfg: LicenseServerConfig) {
    this.oM = cfg.offer.body.o_M.map((x) => BigInt(x)) as unknown as D4;
  }

  offer(): SignedOffer {
    return this.cfg.offer;
  }

  private sign<B>(kind: 'registration' | 'envelope' | 'commit' | 'control', body: B, s?: Sub): Receipt<B> {
    const r = signReceipt(kind, body, this.cfg.receiptSk);
    s?.receipts.push(r as Receipt<unknown>);
    return r;
  }

  register(m: { sid: string; bK: string; bAr: string; hc: string; hd: string; offerHash: string }): Receipt<RegistrationBody> | Err {
    if (this.subs.has(m.sid)) return err('sid-taken');
    if (m.offerHash !== offerHash(this.cfg.offer.body)) return err('offer');
    const b = this.cfg.offer.body;
    const ledger = new SubLedger({ T: b.T, G_c: b.G_c, R_ret: b.R_ret });
    const slot = this.cfg.now();
    ledger.register(slot);
    const s: Sub = {
      sid: m.sid, bK: m.bK, bAr: m.bAr, chains: new ServerChains(hexToBytes(m.hc), hexToBytes(m.hd), 0), ledger,
      openings: new Map(), receipts: [],
    };
    this.subs.set(m.sid, s);
    this.byK.set(m.bK, m.sid);
    return this.sign('registration', { ...m, slot }, s);
  }

  async envelope(sealedHex: string): Promise<Receipt<EnvelopeBody> | Err> {
    const msg = await openOpening(this.cfg.xwingSk, hexToBytes(sealedHex));
    if (!msg) return err('sealed');
    const s = this.subs.get(msg.sid);
    if (!s || aRhash(msg.a_r) !== s.bAr) return err('auth');
    let o: EnvelopeOpening | null = null;
    try {
      o = openingFromMessage(msg, this.cfg.offer.body.P, this.oM, this.cfg.a);
    } catch {
      o = null;
    }
    if (!o) return err('opening');
    const body: EnvelopeBody = { sid: s.sid, run: o.run, m: o.m, cm: msg.cm, tDue: o.tDue };
    if (!s.openings.has(msg.cm)) {
      if (this.byCm.has(msg.cm)) return err('cm-taken');
      if (!s.ledger.addEnvelope({ run: o.run, m: o.m, tDue: o.tDue, cm: msg.cm })) return err('run');
      await this.cfg.storage.writeOpening(s.sid, msg.cm, o); // before the receipt (1.10)
      s.openings.set(msg.cm, { opening: o });
      this.byCm.set(msg.cm, s);
      const l = this.landedCm.get(msg.cm);
      if (l) this.attachLanding(s, msg.cm, l);
      s.ledger.advance(this.frontier);
    }
    return this.sign('envelope', body, s);
  }

  private attachLanding(s: Sub, cm: string, l: { slot: number; idx: number; g: number; era: number }): void {
    const rec = s.openings.get(cm)!;
    rec.idx = l.idx;
    rec.g = l.g;
    rec.nf = envelopeNf(rec.opening, l.idx, l.g, l.era);
    this.byNf.set(rec.nf, { sub: s, cm });
    s.ledger.landed(cm, l.slot);
    const n = this.nfSlot.get(rec.nf);
    if (n !== undefined) s.ledger.spent(cm, n);
  }

  /** the pool's logs through `frontier`: every landed commitment and every nullifier (3.3) */
  sync(frontier: number, landed: Array<{ cm: string; slot: number; idx: number; g: number; era: number }>, nullifiers: Array<{ nf: string; slot: number }>): void {
    for (const l of landed) {
      if (this.landedCm.has(l.cm)) continue;
      this.landedCm.set(l.cm, l);
      const s = this.byCm.get(l.cm);
      if (s) this.attachLanding(s, l.cm, l);
    }
    for (const n of nullifiers) {
      if (this.nfSlot.has(n.nf)) continue;
      this.nfSlot.set(n.nf, n.slot);
      const hit = this.byNf.get(n.nf);
      if (hit) hit.sub.ledger.spent(hit.cm, n.slot);
    }
    this.frontier = Math.max(this.frontier, frontier);
    for (const s of this.subs.values()) s.ledger.advance(this.frontier);
  }

  commit(m: { sid: string; k: number; C: string; link: string }): Receipt<CommitBody> | Err {
    const s = this.subs.get(m.sid);
    if (!s) return err('sid');
    const r = s.chains.commit(m.k, hexToBytes(m.C), hexToBytes(m.link));
    if (r.kind === 'refused') return err('refused');
    return this.sign('commit', { sid: m.sid, gc: s.chains.gc, k: m.k, C: bytesToHex(r.C) }, r.kind === 'accepted' ? s : undefined);
  }

  private controlBody(s: Sub, k: number, action: string, params: string, skipped: boolean, slot: number, x: number): ControlBody {
    const v = s.ledger.view();
    return {
      sid: s.sid, k, action, params, skipped, slot, x, state: v.state, run: v.run, anchor: v.anchor, startMin: v.startMin,
      placedEnd: v.placedEnd, kept: v.kept, bank: v.bank, consumed: s.chains.consumed,
    };
  }

  private readonly applied = new Map<string, Receipt<ControlBody>>();

  reveal(m: { sid: string; k: number; action: Action; params: string; link: string }): Receipt<ControlBody> | Err {
    const s = this.subs.get(m.sid);
    if (!s) return err('sid');
    const key = `${m.sid}:${s.chains.gc}:${m.k}`;
    const r = s.chains.reveal(hexToBytes(m.sid), m.k, m.action, hexToBytes(m.params), hexToBytes(m.link));
    if (r === 'repeat') return this.applied.get(key) ?? err('refused');
    if (r === 'refused') return err('refused');
    const t = this.cfg.now();
    s.ledger.advance(this.frontier);
    let x = t;
    try {
      x = this.apply(s, m.action, m.params, t);
    } catch (e) {
      x = t; // position consumed, nothing applied: the receipt says so through the state
    }
    const rec = this.sign('control', this.controlBody(s, m.k, m.action, m.params, false, t, x), s);
    this.applied.set(key, rec);
    return rec;
  }

  skip(m: { sid: string; k: number; link: string }): Receipt<ControlBody> | Err {
    const s = this.subs.get(m.sid);
    if (!s) return err('sid');
    if (!s.chains.skip(m.k, hexToBytes(m.link))) return err('refused');
    const t = this.cfg.now();
    return this.sign('control', this.controlBody(s, m.k, 'skip', '', true, t, t), s);
  }

  private apply(s: Sub, action: Action, params: string, t: number): number {
    const l = s.ledger;
    switch (action) {
      case 'pause': return l.pauseOrStop(t, false);
      case 'stop': return l.pauseOrStop(t, true);
      case 'resume':
      case 'resubscribe': return l.resume(t);
      case 'restart': return l.restart(t);
      case 'rotate_key': {
        this.byK.delete(s.bK);
        s.bK = params;
        this.byK.set(params, s.sid);
        return t;
      }
      case 'rotate_api': s.bAr = params; return t;
      case 'new_chain': {
        const p = hexToBytes(params);
        s.chains.installNewChain(p.slice(0, 32), p.slice(32, 64), new DataView(p.buffer, p.byteOffset + 64).getUint32(0, true));
        return t;
      }
    }
  }

  status(m: { sid: string; a_r: string; since?: number }) {
    const s = this.subs.get(m.sid);
    if (!s || aRhash(m.a_r) !== s.bAr) return err('auth');
    s.ledger.advance(this.frontier);
    return {
      ledger: s.ledger.view(),
      envelopes: [...s.ledger.rows.values()].map((r) => ({ ...r })),
      consumed: s.chains.consumed,
      gc: s.chains.gc,
      hc: bytesToHex(s.chains.hc),
      receipts: s.receipts.slice(m.since ?? 0),
      lostOpenings: [] as string[],
    };
  }

  /** the key endpoint: an access token per 1.9, or the status word */
  key(K: Uint8Array): { status: 'current'; exp: number } | { status: 'paused' | 'ended' | 'inactive' | 'unknown' } {
    const sid = this.byK.get(b3hex(K));
    const s = sid ? this.subs.get(sid) : undefined;
    if (!s) return { status: 'unknown' };
    s.ledger.advance(this.frontier);
    const exp = s.ledger.token(this.cfg.now(), this.cfg.tokenTtl ?? 9_000);
    if (exp !== null) return { status: 'current', exp };
    return { status: s.ledger.state === 'PAUSED' ? 'paused' : s.ledger.state === 'STOPPED' ? 'inactive' : 'ended' };
  }

  /** the openings of paid envelopes, for the draw service (never the collection key here) */
  paidOpenings(): Array<{ sid: string; cm: string; opening: EnvelopeOpening; idx: number; tree: number; nf: string }> {
    const out = [];
    for (const s of this.subs.values()) {
      for (const [cm, rec] of s.openings) {
        const row = s.ledger.rows.get(cm);
        if (row?.paid && rec.idx !== undefined && rec.nf !== undefined && !this.nfSlot.has(rec.nf)) {
          out.push({ sid: s.sid, cm, opening: rec.opening, idx: rec.idx, tree: rec.g ?? 0, nf: rec.nf });
        }
      }
    }
    return out;
  }

  /** landings per subscription (creations and take-backs), for the draw service's quiet rule */
  lastLandingBySub(): Map<string, number> {
    const m = new Map<string, number>();
    for (const s of this.subs.values()) {
      for (const [cm, rec] of s.openings) {
        const l = this.landedCm.get(cm)?.slot;
        const n = rec.nf ? this.nfSlot.get(rec.nf) : undefined;
        for (const x of [l, n !== undefined && n < rec.opening.tDue ? n : undefined]) {
          if (x !== undefined) m.set(s.sid, Math.max(m.get(s.sid) ?? 0, x));
        }
      }
    }
    return m;
  }
}
