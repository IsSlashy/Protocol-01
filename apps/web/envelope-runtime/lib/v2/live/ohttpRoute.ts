/**
 * The OHTTP route of the build (founder point 9), or null: then the relayer sees the IP and the screens say so.
 * Launch (founder 2026-10-07 point 74): the relay URL may be a path of this site ('/api/v2/ohttp'), resolved against
 * the origin, so one build serves the preview and every production domain. The key config and its pin are the
 * worker's (the gateway); a pin mismatch refuses the route in pool-core.
 */
import type { OhttpRoute, RoutedRelayer } from "@protocol-01/pool-core/envelope";
import type { JobStatusAnswer } from "@protocol-01/pool-core/envelope/transport/ohttpRead";

function hexBytes(h: string): Uint8Array {
  const s = h.trim();
  if (!/^([0-9a-fA-F]{2})*$/.test(s)) throw new Error("OHTTP key config: hex");
  return Uint8Array.from(s.match(/../g) ?? [], (b) => parseInt(b, 16));
}

export function ohttpRouteFromEnv(origin: string, via?: string | null): OhttpRoute | null {
  const production = new URL(origin).origin === "https://styx.cash";
  const relay = production ? "/envelope-service/api/v2/ohttp" : process.env.NEXT_PUBLIC_STYX_ENVELOPE_OHTTP_RELAY_URL;
  const keyHex = production ? "0100201c37c576454e63abd71d7fded667895b0bf5083acd77a78087dadda56e30d00a000400010001" : process.env.NEXT_PUBLIC_STYX_ENVELOPE_OHTTP_KEY_CONFIG;
  const pin = production ? "25d19ded2fba5d67e657dbcb2f6dc5fd2bfbd5a4d09d7cefe51aa416b2143c9f" : process.env.NEXT_PUBLIC_STYX_ENVELOPE_OHTTP_KEY_PIN;
  if (relay !== "/envelope-service/api/v2/ohttp" || !keyHex || !pin) return null;
  // under Tor (founder 2026-10-10, double layer) the .onion base carries the sealed requests, whatever the relay URL says
  return { relayUrl: via ? `${via}/api/v2/ohttp` : new URL(relay, origin).toString(), keyConfig: hexBytes(keyHex), pin, authority: new URL(origin).host };
}

/**
 * speed2-2026-10-15 item 4: the relayer of the page with a job status. The plain route keeps its own (the relayer sees
 * the IP there anyway); the OHTTP route, which has none, asks it as a sealed read of the page's read route, and when
 * that route cannot answer sealed the wallet waits on the chain alone, as before.
 */
export function withSealedStatus(relayer: RoutedRelayer, reads: { status(id: string): Promise<JobStatusAnswer | null> } | null): RoutedRelayer {
  if (relayer.status || !reads) return relayer;
  return {
    ...relayer,
    async status(id) {
      const s = await reads.status(id);
      if (!s) throw new Error("no sealed job status on this route");
      return s;
    },
  };
}
