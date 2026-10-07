// The wallet's side of a control message (SPEC-DELTA-SUBSCRIPTIONS 1.8): commit, check the
// signed commit receipt names the wallet's own C, reveal; skip a position whose commitment is
// foreign; stop after the skip cap and keep the message pending.
import { bytesToHex, eqBytes, hexToBytes } from './codec';
import { msgCommitment, type Action, type WalletChains } from './chains';
import { verifyReceipt, type CommitBody, type ControlBody, type Receipt } from './receipts';

export interface ControlTransport {
  commit(k: number, C: string, link: string): Promise<Receipt<CommitBody> | null>;
  reveal(k: number, action: Action, params: string, link: string): Promise<Receipt<ControlBody> | null>;
  skip(k: number, link: string): Promise<Receipt<ControlBody> | null>;
}

export type SendOutcome =
  | { kind: 'applied'; receipt: Receipt<ControlBody> }
  | { kind: 'pending' }
  | { kind: 'blocked'; skips: number };

export class WalletControl {
  /** positions consumed (closed) as the wallet knows them */
  consumed = 0;
  consecutiveSkips = 0;
  constructor(
    private readonly sid: Uint8Array,
    private chains: WalletChains,
    private readonly receiptPk: string,
    private readonly skipCap = 2,
  ) {}

  get remaining(): number {
    return this.chains.N - this.consumed;
  }

  setChains(c: WalletChains): void {
    this.chains = c;
    this.consumed = 0;
  }

  async send(t: ControlTransport, action: Action, params: Uint8Array): Promise<SendOutcome> {
    const p = bytesToHex(params);
    for (;;) {
      if (this.consecutiveSkips >= this.skipCap) return { kind: 'blocked', skips: this.consecutiveSkips };
      const k = this.consumed + 1;
      const { c, d } = this.chains.links(k);
      const C = msgCommitment(this.sid, this.chains.gc, k, action, params, d);
      const cr = await t.commit(k, bytesToHex(C), bytesToHex(c));
      if (!cr || !verifyReceipt(cr, 'commit', this.receiptPk) || cr.body.k !== k) return { kind: 'pending' };
      if (eqBytes(hexToBytes(cr.body.C), C)) {
        const rr = await t.reveal(k, action, p, bytesToHex(d));
        if (!rr || !verifyReceipt(rr, 'control', this.receiptPk) || rr.body.k !== k || rr.body.skipped) return { kind: 'pending' };
        this.consumed = k;
        this.consecutiveSkips = 0;
        return { kind: 'applied', receipt: rr };
      }
      // a foreign commitment holds position k: open it with the reveal link, apply nothing
      const sr = await t.skip(k, bytesToHex(d));
      if (!sr || !verifyReceipt(sr, 'control', this.receiptPk) || !sr.body.skipped) return { kind: 'pending' };
      this.consumed = k;
      this.consecutiveSkips += 1;
    }
  }
}
