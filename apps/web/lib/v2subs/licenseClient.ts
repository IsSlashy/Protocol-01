// The wallet's client of a v2 license server (SPEC-DELTA-SUBSCRIPTIONS 3.2). Every call goes to
// the license server named in the accepted offer, never to our servers.
import {
  offerFromWire, type Action, type CommitBody, type ControlBody, type ControlTransport, type EnvelopeBody, type Receipt,
  type RegistrationBody, type SignedOffer,
} from '@protocol-01/pay-core/subs-v2';

export type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

export interface StatusReply {
  ledger: { state: string; run: number; anchor: number | null; startMin: number | null; placedEnd: number | null; kept: number; bank: number };
  consumed: number;
  gc: number;
  hc: string;
  receipts: Array<Receipt<unknown>>;
  lostOpenings: string[];
}

export class LicenseClient {
  constructor(private readonly base: string, private readonly fetch: Fetch) {}

  private async post<T>(path: string, body: unknown): Promise<T | null> {
    try {
      const r = await this.fetch(`${this.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!r.ok) return null;
      return (await r.json()) as T;
    } catch {
      return null;
    }
  }

  async offer(): Promise<SignedOffer | null> {
    try {
      const r = await this.fetch(`${this.base}/v2/offer`);
      return r.ok ? offerFromWire((await r.json()) as never) : null;
    } catch {
      return null;
    }
  }

  register(m: { sid: string; bK: string; bAr: string; hc: string; hd: string; offerHash: string }) {
    return this.post<Receipt<RegistrationBody>>('/v2/register', m);
  }
  envelope(sealedHex: string) {
    return this.post<Receipt<EnvelopeBody>>('/v2/envelope', { sealed: sealedHex });
  }
  status(sid: string, a_r: string, since = 0) {
    return this.post<StatusReply>('/v2/status', { sid, a_r, since });
  }

  control(sid: string): ControlTransport {
    return {
      commit: (k: number, C: string, link: string) => this.post<Receipt<CommitBody>>('/v2/control/commit', { sid, k, C, link }),
      reveal: (k: number, action: Action, params: string, link: string) =>
        this.post<Receipt<ControlBody>>('/v2/control/reveal', { sid, k, action, params, link }),
      skip: (k: number, link: string) => this.post<Receipt<ControlBody>>('/v2/control/skip', { sid, k, link }),
    };
  }
}
