// The wallet's subscription records (vault and everlasting backups, SUBS 1.10).
import type {
  EnvSecrets, EnvelopeOpening, Receipt, SignedOffer, SubLedger, WalletEnv, WalletSub,
} from '@protocol-01/pay-core/subs-v2';

export interface EnvRecord {
  opening: EnvelopeOpening;
  secrets: EnvSecrets;
  cm: string;
  env: WalletEnv;
  /** the input(s) set aside for the creation */
  inputs: string[];
  idx?: number;
  g?: number;
  era?: number;
  nf?: string;
  receipt?: Receipt<unknown>;
}

export interface SubRecord {
  sid: string;
  offer: SignedOffer;
  anchored: boolean;
  K: string;
  a_r: string;
  s_c: string;
  g_c: number;
  mode: 'everlasting' | 'recoverable';
  sched: WalletSub;
  envs: Map<string, EnvRecord>;
  receipts: Array<Receipt<unknown>>;
  /** replay of the server's ledger (I6) */
  replay: SubLedger;
  replayMismatches: number;
  pendingControl: { action: string; params: string } | null;
  controlBlocked: boolean;
  /** last slot the license server answered */
  lastAnswer: number;
  unansweredSince: number | null;
  autoPauseAlerted: boolean;
  creations: Map<string, number>;
}

/** JSON with bigints and bytes, for backups (deterministic key order is not needed here) */
export function serialize(v: unknown): Uint8Array {
  const s = JSON.stringify(v, (_k, x) => {
    if (typeof x === 'bigint') return { $b: x.toString() };
    if (x instanceof Uint8Array) return { $u: Array.from(x) };
    if (x instanceof Map) return { $m: [...x.entries()] };
    return x;
  });
  return new TextEncoder().encode(s);
}

export function deserialize<T>(b: Uint8Array): T {
  return JSON.parse(new TextDecoder().decode(b), (_k, x) => {
    if (x && typeof x === 'object') {
      if ('$b' in x) return BigInt(x.$b);
      if ('$u' in x) return new Uint8Array(x.$u);
      if ('$m' in x) return new Map(x.$m);
    }
    return x;
  }) as T;
}
