'use client';
// Screen 1 of the v2 subscriptions: the offer's checked values (S8), the receipt-key fingerprint
// (S16) and the registration, held by spacing when another subscription just had an event.
import { useState } from 'react';
import { DEFAULT_PARAMS, displayValues, fingerprint, hexToBytes, type SignedOffer } from '@protocol-01/pay-core/subs-v2';
import type { SubscriptionWallet } from '@/lib/v2subs/subscriptions';
import type { SubRecord } from '@/lib/v2subs/records';
import { SUBS_STRINGS, sol, type SubsLocale } from './strings';

export interface SubscribeScreenProps {
  wallet: Pick<SubscriptionWallet, 'subscribe' | 'registrationHeldUntil'>;
  offer: SignedOffer;
  linkFingerprint?: string;
  F: bigint;
  /** measured slot duration, ms */
  slotMs: number;
  now: number;
  locale?: SubsLocale;
  slotToDate?: (slot: number) => string;
  onDone(rec: SubRecord): void;
}

export function SubscribeScreen(p: SubscribeScreenProps) {
  const s = SUBS_STRINGS[p.locale ?? 'en'];
  const H = DEFAULT_PARAMS.H;
  const v = displayValues(p.offer.body, p.slotMs, H, p.F);
  const fp = fingerprint(hexToBytes(p.offer.body.receiptPk));
  const [confirmed, setConfirmed] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const when = (slot: number) => (p.slotToDate ? p.slotToDate(slot) : `slot ${slot}`);
  const go = async () => {
    setMsg(null);
    try {
      const rec = await p.wallet.subscribe(p.offer.body.url, { linkFingerprint: p.linkFingerprint, confirmUnanchored: confirmed, now: p.now });
      p.onDone(rec);
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'held') setMsg(s.held(when(p.wallet.registrationHeldUntil ?? p.now)));
      else if (code === 'backup') setMsg(s.errBackup);
      else if (code === 'needs-confirmation') setMsg(s.errConfirm);
      else setMsg(s.errOffer);
    }
  };
  return (
    <section data-testid="v2subs-subscribe">
      <h2>{p.offer.body.merchantId}</h2>
      <p data-testid="v2subs-price">{s.price(sol(p.offer.body.P), (Math.round(v.periodDays * 100) / 100).toString())}</p>
      <p>{s.perDay(sol(Math.round(v.perDayLamports)))}</p>
      <p data-testid="v2subs-max30">{s.max30(sol(v.per30DaysMax))}</p>
      <p data-testid="v2subs-outflow">{s.outflow(sol(v.outflowAtSubscription), H, sol(v.setAsideLamports))}</p>
      <p data-testid="v2subs-fp">{s.fingerprint(fp)}</p>
      {p.linkFingerprint === undefined && (
        <>
          <p>{s.unanchored}</p>
          <label>
            <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> {s.confirmUnanchored}
          </label>
        </>
      )}
      <button type="button" onClick={go}>{s.subscribe}</button>
      {msg && <p role="status">{msg}</p>}
    </section>
  );
}
