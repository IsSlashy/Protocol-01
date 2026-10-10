/**
 * The OHTTP route of the build (founder point 9), or null: then the relayer sees the IP and the screens say so.
 * Launch (founder 2026-10-07 point 74): the relay URL may be a path of this site ('/api/v2/ohttp'), resolved against
 * the origin, so one build serves the preview and every production domain. The key config and its pin are the
 * worker's (the gateway); a pin mismatch refuses the route in pool-core.
 */
import type { OhttpRoute } from "@protocol-01/pool-core";

function hexBytes(h: string): Uint8Array {
  const s = h.trim();
  if (!/^([0-9a-fA-F]{2})*$/.test(s)) throw new Error("OHTTP key config: hex");
  return Uint8Array.from(s.match(/../g) ?? [], (b) => parseInt(b, 16));
}

export function ohttpRouteFromEnv(origin: string, via?: string | null): OhttpRoute | null {
  const relay = process.env.NEXT_PUBLIC_P01_V2_OHTTP_RELAY_URL;
  const keyHex = process.env.NEXT_PUBLIC_P01_V2_OHTTP_KEY_CONFIG;
  const pin = process.env.NEXT_PUBLIC_P01_V2_OHTTP_KEY_PIN;
  if (!relay || !keyHex || !pin) return null;
  // under Tor (founder 2026-10-10, double layer) the .onion base carries the sealed requests, whatever the relay URL says
  return { relayUrl: via ? `${via}/api/v2/ohttp` : new URL(relay, origin).toString(), keyConfig: hexBytes(keyHex), pin, authority: new URL(origin).host };
}
