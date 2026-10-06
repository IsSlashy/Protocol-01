/**
 * WP10c (founder point 47b): the anonymous proof of work on the Vercel v2 routes. Checked before anything else (no
 * parse, no STARK verification, no forward). The challenge is HMAC(P01_V2_POW_SECRET, time bucket): the same for every
 * client. With the durable worker configured, the worker serves the challenge (its difficulty follows the real queue)
 * and checks again; this route then only filters at the base difficulty before forwarding.
 */
import { createPowGate, powSecretFromHex, POW_HEADER, type PowGate } from '@protocol-01/pool-core/pow';
import { v2Service } from '@/lib/v2/service';

let gate: { key: string; g: PowGate } | null = null;

export function webPowGate(): PowGate | null {
  const hex = process.env.P01_V2_POW_SECRET;
  const secret = powSecretFromHex(hex);
  if (!secret) return null;
  const key = `${hex}|${process.env.P01_V2_POW_BASE_BITS ?? ''}`;
  if (gate?.key !== key) {
    const base = Number(process.env.P01_V2_POW_BASE_BITS ?? '') || 16;
    gate = { key, g: createPowGate({
      secret, baseBits: base, maxBits: Number(process.env.P01_V2_POW_MAX_BITS ?? '') || 20,
      // this instance's own queue when it runs flows itself (no worker); the worker has the global one
      load: () => { try { const c = v2Service()?.relayer.counters?.(); return c ? (c.queued + c.running) / 36 : 0; } catch { return 0; } },
    }) };
  }
  return gate.g;
}

/** null = go on; a 428 Response = refused (with the shared challenge), nothing else done */
export function powRefused(req: Request, body: Uint8Array): Response | null {
  const g = webPowGate();
  if (!g) return null;
  const why = g.check(req.headers.get(POW_HEADER), body);
  if (!why) return null;
  return new Response(JSON.stringify({ error: why, ...g.challenge() }), { status: 428, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

/** the header to pass on to the worker */
export const powHeaderOf = (req: Request): Record<string, string> => {
  const v = req.headers.get(POW_HEADER);
  return v ? { [POW_HEADER]: v } : {};
};
