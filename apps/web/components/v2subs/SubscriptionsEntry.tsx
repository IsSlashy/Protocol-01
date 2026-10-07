'use client';
// The entry the integration mounts behind the v2 switch (wp9ui SubscriptionsScreenContext, or the
// classic /app): the offer screen when an offer is open, else the list. It never reads the switch.
import type { SignedOffer } from '@protocol-01/pay-core/subs-v2';
import type { SubscriptionWallet } from '@/lib/v2subs/subscriptions';
import { useLocale } from '@/i18n';
import { SubscribeScreen } from './SubscribeScreen';
import { SubscriptionsScreen } from './SubscriptionsScreen';
import { SUBS_STRINGS, type SubsLocale } from './strings';

export interface SubscriptionsEntryProps {
  subs: SubscriptionWallet | null;
  offer?: { offer: SignedOffer; linkFingerprint?: string } | null;
  F: bigint;
  slotMs: number;
  now: number;
  slotToDate?: (slot: number) => string;
  onBack(): void;
  onSubscribed?(): void;
}

export function SubscriptionsEntry(p: SubscriptionsEntryProps) {
  const locale = (useLocale().locale ?? 'en') as SubsLocale;
  const s = SUBS_STRINGS[locale];
  return (
    <div data-testid="v2subs-entry">
      <button type="button" onClick={p.onBack}>{s.back}</button>
      {p.subs && p.offer && (
        <SubscribeScreen
          wallet={p.subs} offer={p.offer.offer} linkFingerprint={p.offer.linkFingerprint} F={p.F} slotMs={p.slotMs} now={p.now}
          locale={locale} slotToDate={p.slotToDate} onDone={() => p.onSubscribed?.()}
        />
      )}
      {p.subs && <SubscriptionsScreen wallet={p.subs} now={p.now} locale={locale} slotToDate={p.slotToDate} />}
    </div>
  );
}
