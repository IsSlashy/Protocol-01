// Signed receipts of the license server (SPEC-DELTA-SUBSCRIPTIONS 1.4, 1.8): registration,
// envelope, commit, control (reveal or skip). Signed with the receipt key; the wallet verifies
// them with the key it anchored by fingerprint (1.2).
import { bytesToHex, canonical, hexToBytes } from './codec';
import { signWith, verifyWith } from './keys';

export interface RegistrationBody {
  sid: string;
  bK: string;
  bAr: string;
  hc: string;
  hd: string;
  offerHash: string;
  slot: number;
}
export interface EnvelopeBody {
  sid: string;
  run: number;
  m: number;
  cm: string;
  tDue: number;
}
export interface CommitBody {
  sid: string;
  gc: number;
  k: number;
  C: string;
}
export interface ControlBody {
  sid: string;
  k: number;
  action: string;
  params: string;
  skipped: boolean;
  slot: number;
  x: number;
  state: string;
  run: number;
  anchor: number | null;
  startMin: number | null;
  placedEnd: number | null;
  kept: number;
  bank: number;
  consumed: number;
}

export type ReceiptKind = 'registration' | 'envelope' | 'commit' | 'control';
export interface Receipt<B> {
  kind: ReceiptKind;
  body: B;
  sig: string;
}

const msg = (kind: ReceiptKind, body: unknown) => canonical(`P01/v2/receipt/${kind}`, body as never);

export function signReceipt<B>(kind: ReceiptKind, body: B, sk: Uint8Array): Receipt<B> {
  return { kind, body, sig: bytesToHex(signWith(sk, msg(kind, body))) };
}

export function verifyReceipt<B>(r: Receipt<B>, kind: ReceiptKind, pkHex: string): boolean {
  return r.kind === kind && verifyWith(hexToBytes(pkHex), msg(kind, r.body), hexToBytes(r.sig));
}
