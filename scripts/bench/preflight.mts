/**
 * Checks a live run makes BEFORE it spends anything. Each returns what is
 * wrong (a string, or a list of strings) and null / [] when the run may start.
 * None of them has a bypass.
 *
 *   balanceRefusal     the key holds the plan's minimum starting balance
 *                      (funding.mts), computed, never measured;
 *   remainingNeed      what the rest of a flow still needs, before each sample;
 *   purchasePreflight  the deployment says the note-in exchange is on and the
 *                      stock matches (two GETs, fails closed, never POSTs);
 *   serverRefusalCode  the earliest server refusal in a sample log, so the
 *                      runner stops a flow the server refuses instead of
 *                      paying for the next sample;
 *   armedGraphRefusal  the module graph the armed product flows load exists
 *                      (file-system checks only, no product code imported).
 *
 * Why: on 2026-09-23 the subscription smoke run started with 1.059 SOL and no
 * balance check, and the purchase harness withdrew a note to the production
 * till three times before the claim answered 403 EXCHANGE_DISABLED, while the
 * GET of the same route already said `exchange: false` (close-v1 F70).
 *
 * Imports: funding.mts, the pure exchange guard, node builtins. Nothing here
 * prints or takes a key; `apiBase` is the deployment's public origin.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { planNeed, need, maxN, samplesFor, sol, type LiveFlow, type PlanOptions } from './funding.mts';
import { exchangeRefusal } from '../../apps/web/lib/privacy/pool/liveExchangeGuard.ts';

// ------------------------------------------------------------------ balance

/**
 * Null when `balanceLamports` covers the plan's minimum starting balance
 * (every flow of the plan, in run order); otherwise a refusal naming the
 * balance, the need, the shortfall and the largest N the balance allows.
 */
export function balanceRefusal(balanceLamports: number, plan: PlanOptions): string | null {
  const needed = planNeed(plan).minStart;
  if (!Number.isFinite(balanceLamports) || balanceLamports < 0) {
    return `balance ${String(balanceLamports)} lamports is not a readable balance; the plan needs ${sol(needed)} SOL to start`;
  }
  if (balanceLamports >= needed) return null;
  const largest = maxN(balanceLamports, plan);
  return (
    `balance ${sol(balanceLamports)} SOL is below the ${sol(needed)} SOL this plan needs to start ` +
    `(N ${plan.n}, flows ${plan.flows.join(',')}, cache ${plan.cache}; computed by scripts/bench/funding.mts): ` +
    `shortfall ${sol(needed - balanceLamports)} SOL; largest N ${largest} for this balance`
  );
}

/**
 * The minimum balance the runs of `flow` from `fromRun` on still need
 * (0-based over the runs, warm-up included). stark-pipeline counts one run
 * per N, each run holding one sample per circuit.
 */
export function remainingNeed(flow: LiveFlow, plan: PlanOptions, fromRun: number): number {
  if (!Number.isInteger(fromRun) || fromRun < 0) throw new Error(`remainingNeed: fromRun ${fromRun} is not a run index`);
  const perRun = flow === 'stark-pipeline' ? Math.max(1, plan.circuits.length) : 1;
  return need(samplesFor(flow, plan).slice(fromRun * perRun)).minStart;
}

// ------------------------------------------------------------------ purchase

const PURCHASE_DENOMINATION = 1;
/** liveNoteInExchange.test.ts EXPECTED_TILL_CREDIT: 1 SOL minus the 0.5 % unshield fee. */
const PURCHASE_EXPECTED_FLOOR = 995_000_000;

async function getJson(
  fetchImpl: typeof fetch,
  url: string,
  label: string,
  timeoutMs: number,
): Promise<{ body: unknown } | { error: string }> {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      ctrl.abort();
      resolve('timeout');
    }, timeoutMs);
  });
  try {
    const got = await Promise.race([
      (async () => {
        const res = await fetchImpl(url, { method: 'GET', signal: ctrl.signal, headers: { accept: 'application/json' } });
        const text = await res.text();
        return { res, text };
      })(),
      timeout,
    ]);
    if (got === 'timeout') return { error: `GET ${label}: timed out after ${timeoutMs} ms` };
    if (!got.res.ok) return { error: `GET ${label}: HTTP ${got.res.status}` };
    try {
      return { body: JSON.parse(got.text) as unknown };
    } catch {
      return { error: `GET ${label}: the answer is not JSON (HTTP ${got.res.status})` };
    }
  } catch (e) {
    return { error: `GET ${label}: ${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? String(e)}` };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * GET <apiBase>/api/claim-for-payment and <apiBase>/api/issue-note and apply
 * `exchangeRefusal` with a stock of at least n + 1 notes (the warm-up sample
 * takes one). Fails closed: a network error, a non-2xx answer, a body that is
 * not JSON or a timeout is an error. [] when the purchase may start. Never POSTs.
 */
export async function purchasePreflight(
  apiBase: string,
  o: { n: number; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<string[]> {
  const fetchImpl = o.fetchImpl ?? fetch;
  const timeoutMs = o.timeoutMs ?? 15_000;
  const base = apiBase.replace(/\/+$/, '');
  const [terms, stock] = await Promise.all([
    getJson(fetchImpl, `${base}/api/claim-for-payment`, '/api/claim-for-payment', timeoutMs),
    getJson(fetchImpl, `${base}/api/issue-note`, '/api/issue-note', timeoutMs),
  ]);
  const errors: string[] = [];
  if ('error' in terms) errors.push(terms.error);
  if ('error' in stock) errors.push(stock.error);
  if (errors.length > 0) return errors;
  const refusal = exchangeRefusal((terms as { body: unknown }).body, (stock as { body: unknown }).body, {
    token: 'SOL',
    denomination: PURCHASE_DENOMINATION,
    expectedFloor: PURCHASE_EXPECTED_FLOOR,
    minStock: o.n + 1,
  });
  return refusal ? [refusal] : [];
}

// ------------------------------------------------------------------ server refusals

const ROUTE_LINE = /\b(claim-for-payment|issue-note) -> (4\d\d)\b(.*)$/;
const CODE_FIELD = /"code"\s*:\s*"([A-Z][A-Z0-9_]{0,63})"/;

/**
 * The earliest server refusal in a sample log: the `code` of a
 * 'claim-for-payment -> 4xx {...}' or 'issue-note -> 4xx {...}' line
 * (HTTP_<status> when the body carries no code), or 'PURCHASE_REFUSED' for
 * the harness's 'PURCHASE REFUSED BEFORE ANY SPEND' line. Null when none.
 */
export function serverRefusalCode(logText: string): string | null {
  for (const line of logText.split(/\r?\n/)) {
    if (line.includes('PURCHASE REFUSED BEFORE ANY SPEND')) return 'PURCHASE_REFUSED';
    const m = ROUTE_LINE.exec(line);
    if (!m) continue;
    const code = CODE_FIELD.exec(m[3] ?? '');
    return code ? code[1]! : `HTTP_${m[2]}`;
  }
  return null;
}

// ------------------------------------------------------------------ armed module graph

const PROVER_PKG = '@protocol-01/stark-prover';
const PROVER_SUBPATH = './wasm-loader';
/** Node's ESM conditions: the worker imports the loader, it does not require it. */
const ESM_CONDITIONS = new Set(['node', 'import', 'default']);

function pickTarget(t: unknown): string | null {
  if (typeof t === 'string') return t;
  if (Array.isArray(t)) {
    for (const x of t) {
      const r = pickTarget(x);
      if (r) return r;
    }
    return null;
  }
  if (t && typeof t === 'object') {
    for (const [k, v] of Object.entries(t as Record<string, unknown>)) {
      if (!ESM_CONDITIONS.has(k)) continue;
      const r = pickTarget(v);
      if (r) return r;
    }
  }
  return null;
}

const slash = (p: string) => p.split(path.sep).join('/');

/**
 * The armed product flows load `@protocol-01/stark-prover/wasm-loader` through
 * apps/web/lib/privacy/pool/starkProver.worker.ts (liveWorkerShim.ts and the
 * deposit harness's own shim import it). Resolve that specifier from apps/web
 * the way Node does (the node_modules lookup of createRequire(apps/web/package.json),
 * then the package `exports` under the ESM conditions) and require the file to
 * exist; also require apps/web/lib/privacy/pool/starkWasmData.ts. File-system
 * checks only. Null when everything is there.
 */
export function armedGraphRefusal(repoRoot: string): string | null {
  const out: string[] = [];
  const web = path.join(repoRoot, 'apps', 'web');
  const webPkg = path.join(web, 'package.json');

  const wasmData = path.join(web, 'lib', 'privacy', 'pool', 'starkWasmData.ts');
  if (!existsSync(wasmData)) out.push('apps/web/lib/privacy/pool/starkWasmData.ts does not exist (the worker imports the prover blob from it)');

  if (!existsSync(webPkg)) {
    out.push('apps/web/package.json does not exist, so the prover package cannot be resolved from apps/web');
    return out.join('; ');
  }

  const req = createRequire(webPkg);
  const lookup = req.resolve.paths(PROVER_PKG) ?? [];
  const pkgDir = lookup
    .map((d) => path.join(d, ...PROVER_PKG.split('/')))
    .find((d) => existsSync(path.join(d, 'package.json')));
  if (!pkgDir) {
    out.push(`${PROVER_PKG} cannot be resolved from apps/web (no node_modules/${PROVER_PKG}/package.json on Node's lookup path)`);
    return out.join('; ');
  }

  let pkg: { exports?: unknown };
  try {
    pkg = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as { exports?: unknown };
  } catch (e) {
    out.push(`${PROVER_PKG}/package.json is not readable JSON: ${(e as Error).message}`);
    return out.join('; ');
  }
  const exportsMap = pkg.exports;
  const entry =
    exportsMap && typeof exportsMap === 'object' && !Array.isArray(exportsMap)
      ? (exportsMap as Record<string, unknown>)[PROVER_SUBPATH]
      : undefined;
  const target = entry === undefined ? null : pickTarget(entry);
  if (!target) {
    out.push(`${PROVER_PKG} does not export "${PROVER_SUBPATH}" under the import condition`);
    return out.join('; ');
  }
  const file = path.resolve(pkgDir, target);
  if (!existsSync(file)) {
    let shown = slash(path.relative(repoRoot, file));
    try {
      shown = slash(path.relative(realpathSync(repoRoot), path.join(realpathSync(pkgDir), target)));
    } catch {
      /* keep the unresolved form */
    }
    out.push(
      `${PROVER_PKG}/wasm-loader resolves to ${slash(path.normalize(target)).replace(/^\.\//, '')} ` +
        `(${shown}), which does not exist: build the package ` +
        `(pnpm --filter ${PROVER_PKG} build) before an armed run`,
    );
  }
  return out.length === 0 ? null : out.join('; ');
}
