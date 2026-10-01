/**
 * The purchase harness's refusal BEFORE any spend.
 *
 * On 2026-09-23 the purchase harness shielded a note and withdrew it to the
 * production till three times before `/api/claim-for-payment` answered
 * 403 EXCHANGE_DISABLED, although the GET of the same route had already said
 * `exchange: false` (close-v1 F70 hard-codes it). `exchangeRefusal` reads the
 * two GET answers the harness already fetches and names what is wrong, so the
 * harness throws before `poolShieldPrepare` / `poolUnshieldPrepare`.
 *
 * Shapes: apps/web/app/api/claim-for-payment/route.ts GET and
 * apps/web/app/api/issue-note/route.ts GET.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { exchangeRefusal } from './liveExchangeGuard';

const TILL = 'F6R1sEJNLSCNGA3GXtwpofu55XqukDdn3U9jerLtW8wE';
const EXPECT = { token: 'SOL', denomination: 1, expectedFloor: 995_000_000 };

/** The claim-for-payment GET as styx.cash answered it this morning, with the flag turned on. */
function terms(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    configured: true,
    till: TILL,
    priceLamports: 1_000_000_000,
    withdrawalFloorLamports: 995_000_000,
    exchange: true,
    exchangeLegacyCutoff: null,
    reasons: [],
    ...over,
  };
}

/** The issue-note GET as styx.cash answered it this morning. */
function stock(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    configured: true,
    inventorySize: 318,
    issuableNow: true,
    denomination: 1,
    token: 'SOL',
    reasons: [],
    advisories: [],
    ...over,
  };
}

describe('exchangeRefusal', () => {
  it('accepts the live shapes when the exchange is on', () => {
    expect(exchangeRefusal(terms(), stock(), EXPECT)).toBeNull();
    expect(exchangeRefusal(terms(), stock(), { ...EXPECT, minStock: 31 })).toBeNull();
    // issuableNow null = not known this bucket: not a refusal.
    expect(exchangeRefusal(terms(), stock({ issuableNow: null }), EXPECT)).toBeNull();
  });

  it('refuses exchange: false and names F70', () => {
    const r = exchangeRefusal(terms({ exchange: false }), stock(), EXPECT);
    expect(r).not.toBeNull();
    expect(r).toContain('switched off');
    expect(r).toContain('exchange: false');
    expect(r).toContain('F70');
  });

  it('refuses an absent or null exchange flag (strict)', () => {
    const absent = terms();
    delete absent.exchange;
    for (const t of [absent, terms({ exchange: null }), terms({ exchange: 'true' }), terms({ exchange: 1 })]) {
      const r = exchangeRefusal(t, stock(), EXPECT);
      expect(r, JSON.stringify(t)).not.toBeNull();
      expect(r).toContain('exchange');
    }
  });

  it('refuses a terms answer that is not ok or not configured', () => {
    expect(exchangeRefusal(terms({ ok: false }), stock(), EXPECT)).toContain('ok');
    expect(exchangeRefusal(terms({ configured: false }), stock(), EXPECT)).toContain('configured');
    expect(exchangeRefusal(null, stock(), EXPECT)).not.toBeNull();
    expect(exchangeRefusal('nope', stock(), EXPECT)).not.toBeNull();
  });

  it('refuses a floor other than the expected one (the round number included)', () => {
    const r = exchangeRefusal(terms({ withdrawalFloorLamports: 1e9 }), stock(), EXPECT);
    expect(r).toContain('withdrawalFloorLamports');
    const absent = terms();
    delete absent.withdrawalFloorLamports;
    expect(exchangeRefusal(absent, stock(), EXPECT)).toContain('withdrawalFloorLamports');
  });

  it('refuses a till that does not parse as a public key', () => {
    for (const till of ['not-a-key', '', null, undefined, 42, `${TILL}x`, TILL.slice(0, 20)]) {
      const r = exchangeRefusal(terms({ till }), stock(), EXPECT);
      expect(r, String(till)).toContain('till');
    }
  });

  it('refuses a stock answer that does not match', () => {
    expect(exchangeRefusal(terms(), stock({ ok: false }), EXPECT)).toContain('ok');
    expect(exchangeRefusal(terms(), stock({ configured: false }), EXPECT)).toContain('configured');
    expect(exchangeRefusal(terms(), stock({ token: 'USDC' }), EXPECT)).toContain('token');
    expect(exchangeRefusal(terms(), stock({ denomination: 2 }), EXPECT)).toContain('denomination');
    expect(exchangeRefusal(terms(), stock({ issuableNow: false }), EXPECT)).toContain('issuableNow');
    expect(exchangeRefusal(terms(), stock({ inventorySize: 30 }), { ...EXPECT, minStock: 31 })).toContain(
      'inventorySize',
    );
    expect(exchangeRefusal(terms(), null, EXPECT)).not.toBeNull();
  });

  it('names every problem, not only one', () => {
    const r = exchangeRefusal(terms({ exchange: false }), stock({ token: 'USDC' }), EXPECT);
    expect(r).toContain('switched off');
    expect(r).toContain('token');
  });
});

describe('liveNoteInExchange.test.ts calls the guard before any spend (static order)', () => {
  const src = readFileSync(
    fileURLToPath(new URL('./liveNoteInExchange.test.ts', import.meta.url)),
    'utf8',
  );
  const at = (needle: string) => src.indexOf(needle);

  it('imports exchangeRefusal and throws the pinned message', () => {
    expect(src).toMatch(/import \{ exchangeRefusal \} from '\.\/liveExchangeGuard';/);
    expect(src).toContain('PURCHASE REFUSED BEFORE ANY SPEND: ${refusal}');
  });

  it('calls exchangeRefusal( after both GETs and before any shield, withdrawal or transfer', () => {
    const guard = at('exchangeRefusal(');
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeGreaterThan(at('/api/issue-note`)'));
    expect(guard).toBeGreaterThan(at('/api/claim-for-payment`)'));
    for (const spend of ['poolShieldPrepare', 'poolUnshieldPrepare', 'sendAndConfirmTransaction(', 'poolShieldExecute', 'poolUnshieldExecute']) {
      expect(at(spend), spend).toBeGreaterThan(0);
      expect(guard, `exchangeRefusal( must come before the earliest ${spend}`).toBeLessThan(at(spend));
    }
  });
});
