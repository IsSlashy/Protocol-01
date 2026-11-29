/**
 * The v1 notes the user holds, for the one balance and for migrate_v1 (founder 2026-10-04 point 4): every send
 * goes through v2, and a held v1 note of the 0.1, 1 or 10 SOL pool pays by moving into v2 first, through our
 * relayer, never by a public v1 withdrawal to the receiver. The list comes from the privacy worker (local blobs
 * first, then the chain scan, whose `spent` is a reading); only notes the chain scan saw unspent are offered. The
 * proof is made inside the worker (poolMigrateV1Prove): the note's secrets never reach this thread.
 */
import { PublicKey, Transaction } from "@solana/web3.js";
import type { V1MigrationProof, V1Prover } from "@protocol-01/pool-core/envelope/migrate";
import { loadEncryptedNotes, mergeScanWithLocal, scanPool, scanPoolLocal } from "@/lib/privacy/shieldClient";
import { poolRequest } from "@/lib/privacy/workerClient";
import type { PoolNoteView } from "@/lib/privacy/worker/poolHandlers";
import type { PoolMigrateV1ProveResponse } from "@/lib/privacy/worker/poolMigrateV1";

export interface V1NoteRef {
  id: string;
  lamports: bigint;
}

const MOVABLE = new Set([0.1, 1, 10]);

/** The movable notes of a scan: SOL, 0.1, 1 or 10 SOL, seen unspent by the chain (never a local default). */
export function movableNotes(notes: readonly PoolNoteView[]): V1NoteRef[] {
  return notes
    .filter((n) => n.token === "SOL" && MOVABLE.has(n.denomination) && !n.spent && n.spentKnown !== false)
    .map((n) => ({ id: `${n.denomination}:${n.leafIndex}`, lamports: BigInt(Math.round(n.denomination * 1e9)) }));
}

export function parseV1NoteId(id: string): { denomination: number; leafIndex: number } {
  const m = /^(0\.1|1|10):(\d+)$/.exec(id);
  if (!m) throw new Error("not a v1 note id");
  return { denomination: Number(m[1]), leafIndex: Number(m[2]) };
}

export function proofFromWorker(r: PoolMigrateV1ProveResponse): V1MigrationProof {
  return {
    pool: { denomination: BigInt(r.denomination), pool: new PublicKey(r.pool), tree: new PublicKey(r.tree) },
    nullifier: Uint8Array.from(r.nullifier),
    merkleRoot: Uint8Array.from(r.merkleRoot),
    subtreeRoot: BigInt(r.subtreeRoot),
    siblings: r.siblings.map((s) => BigInt(s)),
    directions: r.directions,
    c7Buffer: new PublicKey(r.c7Buffer),
    uploads: r.uploads.map((b) => Transaction.from(Buffer.from(b, "base64"))),
  };
}

export function v1Bridge(meta: string, owner: string) {
  let notes: V1NoteRef[] = [];
  return {
    list: () => notes,
    /** local first paint is NOT used for the list (its `spent` is a default); the chain scan decides */
    async refresh(): Promise<V1NoteRef[]> {
      let local: PoolNoteView[] = [];
      try {
        local = (await scanPoolLocal(meta, owner)).notes;
      } catch {
        local = [];
      }
      const chain = await scanPool(meta, "SOL");
      notes = movableNotes(mergeScanWithLocal(chain.notes, local).filter((n) => chain.notes.some((c) => c.pool === n.pool && c.leafIndex === n.leafIndex)));
      return notes;
    },
    prover: {
      async proveToRecipient(noteId, recipient, relayerKey) {
        const { denomination, leafIndex } = parseV1NoteId(noteId);
        const r = await poolRequest({
          kind: "poolMigrateV1Prove",
          meta,
          token: "SOL",
          denomination,
          leafIndex,
          encryptedNotes: await loadEncryptedNotes(meta, owner),
          recipient: recipient.toBase58(),
          relayerKey: relayerKey.toBase58(),
        });
        return proofFromWorker(r);
      },
    } satisfies V1Prover,
  };
}

/**
 * privacy-2026-11 fix 11 (plan review P7): the v1 bridge of a private balance opened with its own signature alone. The
 * v1 identity (the older pools' signature) is no longer asked to open the balance: until it is given the bridge holds
 * no note, and "Look for my old v1 funds" asks it first (`meta` then answers). The same bridge, by meta, after that.
 */
export function lazyV1Bridge(meta: () => string | null, owner: string) {
  let inner: ReturnType<typeof v1Bridge> | null = null;
  let innerMeta: string | null = null;
  const current = () => {
    const m = meta();
    if (!m) return null;
    if (m !== innerMeta) {
      inner = v1Bridge(m, owner);
      innerMeta = m;
    }
    return inner;
  };
  return {
    /** whether the v1 identity is here (the search needs it) */
    ready: () => !!meta(),
    list: (): V1NoteRef[] => current()?.list() ?? [],
    async refresh(): Promise<V1NoteRef[]> {
      const b = current();
      if (!b) throw new Error("the older pools' signature was not given");
      return b.refresh();
    },
    prover: {
      async proveToRecipient(noteId, recipient, relayerKey) {
        const b = current();
        if (!b) throw new Error("the older pools' signature was not given");
        return b.prover.proveToRecipient(noteId, recipient, relayerKey);
      },
    } satisfies V1Prover,
  };
}
