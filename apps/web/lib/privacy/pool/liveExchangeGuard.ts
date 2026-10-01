/**
 * Refuse the note-in exchange BEFORE any spend, from the two GET answers the
 * purchase harness already reads. Pure: no fetch, no chain, no clock.
 *
 * Why it exists: on 2026-09-23 the purchase harness shielded a note and
 * withdrew it to the production till three times before the POST of
 * `/api/claim-for-payment` answered 403 EXCHANGE_DISABLED. The GET of the same
 * route had already said `exchange: false` (close-v1 F70 hard-codes it). A
 * withdrawal to the till cannot be undone, so the refusal has to come from the
 * GET, before `poolShieldPrepare` / `poolUnshieldPrepare`.
 *
 * Shapes read:
 *   - apps/web/app/api/claim-for-payment/route.ts GET:
 *     { ok, configured, till, priceLamports, withdrawalFloorLamports,
 *       exchange, exchangeLegacyCutoff, reasons }
 *   - apps/web/app/api/issue-note/route.ts GET:
 *     { ok, configured, inventorySize, issuableNow, denomination, token, reasons }
 *
 * `null` means every check passed. Otherwise the string names each field that
 * failed, joined with '; '. The flag is strict: only `exchange === true` lets
 * a spend start; false, null, absent or any other value refuses.
 */
import { PublicKey } from '@solana/web3.js';

export interface ExchangeExpectation {
  /** The token the harness spends, e.g. 'SOL'. */
  token: string;
  /** The note denomination the harness gives up and expects back. */
  denomination: number;
  /** What a withdrawal to the till must credit it (denomination minus the pool fee). */
  expectedFloor: number;
  /**
   * The fewest notes the stock must hold. `inventorySize` counts what was
   * CONFIGURED, not what is still unissued (issue-note route), so passing this
   * check is necessary, never sufficient.
   */
  minStock?: number;
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function show(v: unknown): string {
  if (v === undefined) return 'absent';
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function parsesAsPublicKey(v: unknown): boolean {
  if (typeof v !== 'string' || v.length === 0) return false;
  try {
    new PublicKey(v);
    return true;
  } catch {
    return false;
  }
}

export function exchangeRefusal(
  terms: unknown,
  stock: unknown,
  expect: ExchangeExpectation,
): string | null {
  const out: string[] = [];

  // ------------------------------------------- claim-for-payment GET
  if (!isRecord(terms)) {
    out.push(`claim-for-payment terms: not a JSON object (${show(terms)})`);
  } else {
    if (terms.ok !== true) out.push(`claim-for-payment ok: ${show(terms.ok)}, expected true`);
    if (terms.configured !== true) {
      out.push(
        `claim-for-payment configured: ${show(terms.configured)}, expected true (reasons ${show(terms.reasons)})`,
      );
    }
    if (!parsesAsPublicKey(terms.till)) {
      out.push(`claim-for-payment till: ${show(terms.till)} does not parse as a public key`);
    }
    if (terms.exchange === false) {
      out.push('the deployment reports the note-in exchange switched off (exchange: false; audit F70)');
    } else if (terms.exchange !== true) {
      out.push(
        `claim-for-payment exchange: ${show(terms.exchange)}; only exchange: true lets a spend start ` +
          '(a deployment that does not say the exchange is on is treated as off; audit F70)',
      );
    }
    if (terms.withdrawalFloorLamports !== expect.expectedFloor) {
      out.push(
        `claim-for-payment withdrawalFloorLamports: ${show(terms.withdrawalFloorLamports)}, expected ${expect.expectedFloor}`,
      );
    }
  }

  // --------------------------------------------------- issue-note GET
  if (!isRecord(stock)) {
    out.push(`issue-note stock: not a JSON object (${show(stock)})`);
  } else {
    if (stock.ok !== true) out.push(`issue-note ok: ${show(stock.ok)}, expected true`);
    if (stock.configured !== true) {
      out.push(`issue-note configured: ${show(stock.configured)}, expected true (reasons ${show(stock.reasons)})`);
    }
    if (stock.token !== expect.token) out.push(`issue-note token: ${show(stock.token)}, expected ${show(expect.token)}`);
    if (stock.denomination !== expect.denomination) {
      out.push(`issue-note denomination: ${show(stock.denomination)}, expected ${expect.denomination}`);
    }
    if (stock.issuableNow === false) {
      out.push('issue-note issuableNow: false (the deployment says it cannot issue a note now)');
    }
    if (
      expect.minStock !== undefined &&
      typeof stock.inventorySize === 'number' &&
      !(stock.inventorySize >= expect.minStock)
    ) {
      out.push(
        `issue-note inventorySize: ${stock.inventorySize}, below the ${expect.minStock} notes this run needs ` +
          '(inventorySize counts what was configured, so this check is necessary only)',
      );
    }
  }

  return out.length === 0 ? null : out.join('; ');
}
