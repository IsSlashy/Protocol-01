// The merchant SDK's own v2 tests: the draw service (S10) and the reference license HTTP server
// (routes, and no IP kept: principal goal (c)). Positive controls in each.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PARAMS, SLOTS_PER_DAY as DAY, randomFelts, type D4, type EnvelopeOpening, type VjsSpec } from '../../../pay-core/src/subs-v2/index';
import { DrawService, type OpeningSource } from './drawService';
import { createLicenseHttpServer } from './httpServer';
import { LicenseServer } from './licenseServer';
import { createMerchantPlan } from './plan';

const P = 1_000_000_000n;
const F = 650_000n;
const T = 30 * DAY;
let seed = 3;
const rng = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
const opening = (m: number, tDue: number): EnvelopeOpening => ({
  run: 0, m, P, tDue, oS: randomFelts(4) as unknown as D4, oM: randomFelts(4) as unknown as D4, psi: randomFelts(8), r: randomFelts(8), rho: randomFelts(4) as unknown as D4, a: 0n,
});

function source(n: number, landings: Map<string, number>): OpeningSource {
  const paid = Array.from({ length: n }, (_, i) => ({ sid: `s${i % 7}`, cm: `cm${i}`, opening: opening(i, (i % 10) * DAY + T), idx: i, tree: i % 2, nf: `nf${i}` }));
  return { paidOpenings: () => paid, lastLandingBySub: () => landings };
}

async function runDraws(params = DEFAULT_PARAMS, landings = new Map<string, number>()) {
  const order: string[] = [];
  const svc = new DrawService({
    source: source(40, landings), d_M: randomFelts(1)[0], beta_M: randomFelts(12), F, rng, params,
    backup: { writePending: async (id) => void order.push(`backup:${id}`) },
    prover: { prove: async (spec: VjsSpec) => { order.push(`prove:${spec.inputs.length}`); return { landedSlot: 0 }; } },
  });
  const specs: VjsSpec[] = [];
  for (let now = T; now < T + 50 * DAY; now += 375) {
    const s = await svc.tick(now);
    if (s) specs.push(s);
  }
  return { svc, specs, order };
}

describe('merchant SDK v2: draw service (S10)', () => {
  it('draws uniform in [t_due + 1 day, t_due + 30 days], at most one per epoch, paired in one tree, internal, backup before the handoff', async () => {
    const { svc, specs, order } = await runDraws();
    const tDue = new Map(Array.from({ length: 40 }, (_, i) => [`cm${i}`, (i % 10) * DAY + T]));
    expect(svc.drawn.flatMap((d) => d.cms).length).toBe(40);
    for (const d of svc.drawn) for (const cm of d.cms) {
      expect(d.slot).toBeGreaterThanOrEqual(tDue.get(cm)! + DAY);
      expect(d.slot).toBeLessThanOrEqual(tDue.get(cm)! + 30 * DAY);
    }
    const epochs = svc.drawn.map((d) => Math.floor(d.slot / DEFAULT_PARAMS.E));
    expect(new Set(epochs).size).toBe(epochs.length);
    expect(svc.drawn.some((d) => d.cms.length === 2)).toBe(true);
    for (const s of specs) {
      expect(s.pk).toBe(0);
      expect(s.vOut).toBe(0n);
      expect(s.purpose).toBe('draw');
      expect(s.outputs[0].v).toBe(BigInt(s.inputs.length) * P - F);
    }
    for (let i = 0; i < order.length; i += 2) expect(order[i].startsWith('backup:')).toBe(true);
  });
  it('none in the 24 hours after a landing of the same subscription', async () => {
    const landings = new Map(Array.from({ length: 7 }, (_, i) => [`s${i}`, T + 5 * DAY]));
    const { svc } = await runDraws(DEFAULT_PARAMS, landings);
    for (const d of svc.drawn) expect(d.slot < T + 5 * DAY || d.slot >= T + 6 * DAY).toBe(true);
  });
  it('positive control: a draw window starting at the due slot draws inside the first day (red for the rule)', async () => {
    const { svc } = await runDraws({ ...DEFAULT_PARAMS, drawMin: 0, drawMax: 375 });
    expect(svc.drawn.some((d) => d.slot < T + DAY)).toBe(true);
  });
});

describe('merchant SDK v2: reference license HTTP server', () => {
  it('serves the offer and a registration; the code keeps no client address (principal goal (c))', async () => {
    const plan = createMerchantPlan({ merchantId: 'm', planId: 'p', P, T_days: 30, url: 'https://lic.test', nk_D: randomFelts(4) as unknown as D4, expiryUnix: 4e9 });
    const ls = new LicenseServer({ offer: plan.offer, receiptSk: plan.receiptSk, xwingSk: plan.xwingSk, a: 0n, now: () => 1_000, storage: { writeOpening: async () => {} } });
    const srv = createLicenseHttpServer(ls).listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      const offer = await (await fetch(`${base}/v2/offer`)).json();
      expect(offer.body.receiptPk).toBe(plan.offer.body.receiptPk);
      const bad = await fetch(`${base}/v2/register`, { method: 'POST', body: JSON.stringify({ sid: 'x' }) });
      expect(bad.ok).toBe(false);
    } finally {
      srv.close();
    }
    const here = fileURLToPath(new URL('.', import.meta.url));
    for (const f of ['httpServer.ts', 'licenseServer.ts', 'drawService.ts']) {
      const src = readFileSync(`${here}${f}`, 'utf8');
      // positive control of the scan: the word is found in this test's own source
      expect(/remoteAddress|x-forwarded-for|x-real-ip|socket\.remote/i.test(src), f).toBe(false);
    }
    expect(/remoteAddress/.test(readFileSync(fileURLToPath(import.meta.url), 'utf8'))).toBe(true);
  });
  it('the collection key stays in the draw service: the license server config has no nk_D, d_M or beta_M', () => {
    const src = readFileSync(fileURLToPath(new URL('./licenseServer.ts', import.meta.url)), 'utf8');
    expect(/nk_D|d_M|beta_M/.test(src)).toBe(false);
  });
});
