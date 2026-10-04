'use client';
// Screen 2 of the v2 subscriptions: each subscription's state, the periods set aside, the kept
// time as the ledger replay has it (S8), the running-dry warning (S9) and pause, stop, resume
// (S7), held by spacing when another subscription just had an event.
import { useState } from 'react';
import { DEFAULT_PARAMS, SLOTS_PER_DAY, futureEnvs, reserveEnd } from '@protocol-01/pay-core/subs-v2';
import type { SubscriptionWallet } from '@/lib/v2subs/subscriptions';
import { SUBS_STRINGS, sol, type SubsLocale } from './strings';

export interface SubscriptionsScreenProps {
  wallet: Pick<SubscriptionWallet, 'subs' | 'pause' | 'resume' | 'heldUntil'>;
  now: number;
  locale?: SubsLocale;
  slotToDate?: (slot: number) => string;
}

export function SubscriptionsScreen(p: SubscriptionsScreenProps) {
  const s = SUBS_STRINGS[p.locale ?? 'en'];
  const [, bump] = useState(0);
  const when = (slot: number) => (p.slotToDate ? p.slotToDate(slot) : `slot ${slot}`);
  const recs = [...p.wallet.subs.values()];
  const act = async (sid: string, a: 'pause' | 'stop' | 'resume') => {
    if (a === 'resume') await p.wallet.resume(sid, 'resume', p.now);
    else await p.wallet.pause(sid, p.now, a === 'stop');
    bump((x) => x + 1);
  };
  if (!recs.length) return <p>{s.none}</p>;
  return (
    <section data-testid="v2subs-list">
      <h2>{s.title}</h2>
      {recs.map((r) => {
        const ahead = futureEnvs(r.sched, p.now, DEFAULT_PARAMS);
        const end = reserveEnd(r.sched);
        const held = p.wallet.heldUntil(r.sid);
        const kept = r.replay.view().kept;
        return (
          <article key={r.sid} data-testid={`v2subs-sub-${r.sid}`}>
            <h3>{r.offer.body.merchantId}</h3>
            <p>{s.price(sol(r.offer.body.P), String(r.offer.body.T_days))}</p>
            <p>{s.state[r.sched.state]}</p>
            <p>{s.setAside(ahead.length, sol(BigInt(ahead.length) * r.offer.body.P))}</p>
            {end !== null && <p>{s.reserveEnd(when(end))}</p>}
            {kept > 0 && <p>{s.kept((Math.floor((kept / SLOTS_PER_DAY) * 10) / 10).toString())}</p>}
            {r.sched.dry && <p role="alert">{s.dry}</p>}
            {held !== null && <p role="status">{s.held(when(held))}</p>}
            {r.sched.state === 'ACTIVE' && held === null && (
              <>
                <button type="button" onClick={() => act(r.sid, 'pause')}>{s.pause}</button>
                <button type="button" onClick={() => act(r.sid, 'stop')}>{s.stop}</button>
              </>
            )}
            {r.sched.state === 'PAUSED' && held === null && <button type="button" onClick={() => act(r.sid, 'resume')}>{s.resume}</button>}
          </article>
        );
      })}
    </section>
  );
}
