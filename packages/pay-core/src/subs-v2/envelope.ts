// The monthly envelope (okind 2) of SPEC-DELTA-SUBSCRIPTIONS 1.3: its opening, commitment and
// nullifier, and the opening message sealed to the license server's X-Wing key (1.4).
import { b3hex, open, seal } from './keys';
import { bytesToHex, canonical, hexToBytes, utf8ToBytes } from './codec';
import { d4Hex, envOwner, leafOf, nfClaim, noteX, ownerDigest, type D4, type Felt } from './p2';
import type { EnvSecrets } from './derive';

export interface EnvelopeOpening {
  run: number;
  m: number;
  P: bigint;
  tDue: number;
  oS: D4;
  /** the merchant's Ed25519 key in its 5 statement limbs (decision 92) */
  pkM: Felt[];
  psi: Felt[];
  r: Felt[];
  /** nf of the creation's slot-1 input */
  rho: D4;
  /** pool asset index */
  a: bigint;
}

export const ENVELOPE_TAG = 4n;

export const subscriberOwner = (nk: D4, s: EnvSecrets): D4 => ownerDigest(nk, s.d_S, s.beta_S);
export const envelopeOwner = (o: EnvelopeOpening): D4 => envOwner(o.oS, o.pkM, BigInt(o.tDue));
export const envelopeLeaf = (o: EnvelopeOpening): D4 =>
  leafOf(o.P, o.a, ENVELOPE_TAG, o.rho, noteX(envelopeOwner(o), o.psi, o.r), o.r);
export const envelopeCm = (o: EnvelopeOpening): string => d4Hex(envelopeLeaf(o));
export const envelopeNf = (o: EnvelopeOpening, idx: number, g: number, era: number): string =>
  d4Hex(nfClaim(envelopeLeaf(o), o.rho, o.psi, BigInt(idx), BigInt(g), BigInt(era)));

const s = (x: readonly bigint[]) => x.map((v) => v.toString());
const b = (x: string[]) => x.map((v) => BigInt(v));

/** what the server learns: never d_S or beta_S */
export interface OpeningMessage {
  sid: string;
  a_r: string;
  run: number;
  m: number;
  tDue: number;
  oS: string[];
  psi: string[];
  r: string[];
  rho: string[];
  cm: string;
}

export function openingMessage(sid: Uint8Array, a_r: Uint8Array, o: EnvelopeOpening): OpeningMessage {
  return {
    sid: bytesToHex(sid),
    a_r: bytesToHex(a_r),
    run: o.run,
    m: o.m,
    tDue: o.tDue,
    oS: s(o.oS),
    psi: s(o.psi),
    r: s(o.r),
    rho: s(o.rho),
    cm: envelopeCm(o),
  };
}

export const sealOpening = (serverXwingPk: Uint8Array, msg: OpeningMessage): Promise<Uint8Array> =>
  seal(serverXwingPk, canonical('P01/v2/env-msg', msg as never));

export async function openOpening(serverXwingSk: Uint8Array, sealed: Uint8Array): Promise<OpeningMessage | null> {
  const pt = await open(serverXwingSk, sealed);
  if (!pt) return null;
  const prefix = utf8ToBytes('P01/v2/env-msg\0');
  if (pt.length < prefix.length || prefix.some((x, i) => pt[i] !== x)) return null;
  try {
    return JSON.parse(new TextDecoder().decode(pt.subarray(prefix.length))) as OpeningMessage;
  } catch {
    return null;
  }
}

/** the server's view: the opening with the plan's P, pk_M and the pool's a; null when cm does not match */
export function openingFromMessage(m: OpeningMessage, P: bigint, pkM: Felt[], a: bigint): EnvelopeOpening | null {
  if (m.oS.length !== 4 || m.psi.length !== 8 || m.r.length !== 8 || m.rho.length !== 4) return null;
  const o: EnvelopeOpening = {
    run: m.run, m: m.m, P, tDue: m.tDue, oS: b(m.oS) as unknown as D4, pkM, psi: b(m.psi), r: b(m.r),
    rho: b(m.rho) as unknown as D4, a,
  };
  return envelopeCm(o) === m.cm ? o : null;
}

export const aRhash = (hex: string): string => b3hex(hexToBytes(hex));
