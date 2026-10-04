/**
 * The v2 relayer and mirror of this deployment (server only), built once from
 * the environment: P01_V2_RELAYER_SECRET_KEY (JSON array or base58),
 * P01_V2_RPC_URLS (comma-separated fan-out list; each provider's terms of
 * service are an open item), P01_V2_ERA, P01_V2_FIRST_SLOT, P01_V2_EPOCH_SLOTS.
 * Unconfigured: the routes answer 503. Nothing here logs an IP.
 */
import bs58 from 'bs58';
import { Keypair } from '@solana/web3.js';
import { createService, type Service } from '@protocol-01/pool-core/relayer/service';

let svc: Service | null | undefined;

export function v2Service(): Service | null {
  if (svc !== undefined) return svc;
  const raw = process.env.P01_V2_RELAYER_SECRET_KEY?.trim();
  const urls = (process.env.P01_V2_RPC_URLS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!raw || urls.length === 0) return (svc = null);
  try {
    const signer = Keypair.fromSecretKey(raw.startsWith('[') ? Uint8Array.from(JSON.parse(raw) as number[]) : bs58.decode(raw));
    svc = createService({
      rpcUrls: urls, signer, era: BigInt(process.env.P01_V2_ERA ?? '0'), firstSlot: Number(process.env.P01_V2_FIRST_SLOT ?? '0'),
      epochSlots: Number(process.env.P01_V2_EPOCH_SLOTS ?? '750'), bufferRentLamports: 1_228_759_680,
    });
  } catch {
    svc = null;
  }
  return svc;
}

/** The client address, for the in-memory limiter of the current window only. */
export function clientIp(h: Headers): string {
  return (h.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'unknown';
}
