/**
 * The v2 relayer and mirror of this deployment (server only), built once from
 * the environment: P01_V2_RELAYER_SECRET_KEY (JSON array or base58),
 * P01_V2_RPC_URLS (comma-separated fan-out list; each provider's terms of
 * service are an open item), P01_V2_ERA, P01_V2_FIRST_SLOT, P01_V2_EPOCH_SLOTS.
 * P01_V2_ALT (the pool's address lookup table: claims need it),
 * P01_V2_OHTTP_SECRET_KEY (32-byte X25519 key, hex) and P01_V2_OHTTP_KEY_ID run
 * the OHTTP gateway (RFC 9458).
 * Unconfigured: the routes answer 503. Nothing here logs an IP.
 */
import bs58 from 'bs58';
import { Keypair, PublicKey } from '@solana/web3.js';
import { budgetFromEnv, createService, PER_FLOW_BUFFER_RENT, type Service } from '@protocol-01/pool-core/relayer/service';
import { createGateway, type Gateway, type GatewayKem } from '@protocol-01/pool-core/ohttp';
import { randomBytes } from 'node:crypto';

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
      epochSlots: Number(process.env.P01_V2_EPOCH_SLOTS ?? '750'), bufferRentLamports: PER_FLOW_BUFFER_RENT,
      altAddress: process.env.P01_V2_ALT ? new PublicKey(process.env.P01_V2_ALT.trim()) : undefined,
      // one fixed budget (founder 2026-10-05): the floor kept free and the stop-loss, ON by default (16 SOL budget,
      // 1 SOL lifetime loss) and read from the chain, so every serverless instance and every cold start shares it
      budget: budgetFromEnv(process.env),
      abuse: process.env.P01_V2_LOSS_LAMPORTS_PER_DAY ? { lossLamportsPerDay: BigInt(process.env.P01_V2_LOSS_LAMPORTS_PER_DAY.trim()) } : undefined,
      // WP10c: with the durable worker configured, this instance serves the mirror only: no discreet ticker, no reaper
      ...(process.env.P01_V2_WORKER_URL?.trim() ? { tickMs: 0, reapEveryMs: 0 } : {}),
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

let gw: Promise<Gateway | null> | undefined;

/** The KEM a P01_V2_OHTTP_KEM value names, or null when it names none this code runs. */
export function v2GatewayKem(v: string | undefined): GatewayKem | null {
  const t = v?.trim().toLowerCase() ?? '';
  return t === '' || t === 'x25519' ? 'x25519' : t === 'hybrid' ? 'hybrid' : null;
}

/** The OHTTP gateway of this deployment, or null when P01_V2_OHTTP_SECRET_KEY is not set. */
export function v2Gateway(): Promise<Gateway | null> {
  if (gw !== undefined) return gw;
  const hex = process.env.P01_V2_OHTTP_SECRET_KEY?.trim() ?? '';
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return (gw = Promise.resolve(null));
  // D1 (2026-12-07): P01_V2_OHTTP_KEM names the key's KEM, x25519 (unset: what ran before) or hybrid. An unknown name
  // leaves the gateway off: a typing mistake must not fall back to the classical KEM in silence.
  const kem = v2GatewayKem(process.env.P01_V2_OHTTP_KEM);
  if (!kem) return (gw = Promise.resolve(null));
  gw = createGateway({ keyId: Number(process.env.P01_V2_OHTTP_KEY_ID ?? '1') & 0xff, secretKey: Uint8Array.from(Buffer.from(hex, 'hex')), kem, randomBytes: (n) => new Uint8Array(randomBytes(n)) }).catch(() => null);
  return gw;
}
