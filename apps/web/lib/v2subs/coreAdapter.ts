// What the subscription wallet needs from the client core (wp9core, @protocol-01/pool-core).
// An interface: the integration step plugs the real core (vjs.buildEnvelopeCreation,
// buildTakeBack, buildDraw, notes.ownerDigest, the wallet's backups, sync and guard).
import type { D4, Felt, VjsSpec } from '@protocol-01/pay-core/subs-v2';

export interface MatureNote {
  id: string;
  v: bigint;
  /** tree index */
  g: number;
  idx: number;
  era: number;
  kind: number;
}

export interface LandedEvent {
  cm: string;
  slot: number;
  idx: number;
  g: number;
  era: number;
}

export interface SyncBatch {
  frontier: number;
  landed: LandedEvent[];
  nullifiers: Array<{ nf: string; slot: number }>;
}

export interface SubsCore {
  /** S_258(nk || d || beta) of this wallet (o_S of an envelope); nk itself never leaves the core */
  ownerDigest(d: bigint, beta: Felt[]): D4;
  backup: {
    /** vault + local medium; REJECTS when the local medium write fails */
    writePending(id: string, bytes: Uint8Array): Promise<void>;
    confirm(id: string): Promise<void>;
    clear(id: string): Promise<void>;
  };
  matureNotes(): Promise<MatureNote[]>;
  /** the nullifier of an own note (the envelope's rho when it sits in slot 1) */
  nullifierOf(noteId: string): Promise<D4>;
  /** immediate send; resolves from the log subscription with the landing */
  sendVjs(spec: VjsSpec): Promise<{ attempts: number; landedSlot: number; cm: [string, string]; nf: [string, string]; idx: [number, number]; g: number; era: number }>;
  /** the receiver guard: the merchant sees P and the second a creation lands */
  guard(amountLamports: bigint, plannedSlot: number): Promise<{ ok: boolean; crowd: number; threshold: number; waitUntilSlot?: number }>;
  pool(): Promise<{ a: bigint; F: bigint; V_min: bigint; C_note: bigint; E: number; W: number; currentSlot: number; slotMs: number }>;
  onSync(cb: (b: SyncBatch) => void): () => void;
}
