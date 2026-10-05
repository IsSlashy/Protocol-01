/**
 * The orphan-buffer reaper (founder 2026-10-05 ~21:30: one fixed budget, no abuse, "meme si la personne ferme son
 * navigateur"). A flow runs on the relayer, detached from the browser, and gives its buffer rent back when its pool
 * transaction lands or its close_per_flow does. What can still strand a buffer is the relayer process itself: killed
 * or restarted mid-flow, a serverless instance frozen after the ack, an RPC error on the close. The reaper closes
 * every per-flow buffer of the relayer key that no flow of this process holds and that is older than any flow can
 * live (minAgeSlots: the statement window and a margin), so a buffer of a flow still running in ANOTHER instance of
 * the same key is never touched. close_per_flow is signed by the key itself; all rent comes back to it.
 */
import type { PublicKey } from '@solana/web3.js';

export interface ReaperDeps {
  /** the per-flow buffers (not protocol-owned) whose header names the relayer key as authority */
  listBuffers: () => Promise<{ pubkey: PublicKey; lamports: number }[]>;
  /** the slot of the buffer's first transaction (its tx A), or null when it cannot be read */
  createdSlot: (b: PublicKey) => Promise<number | null>;
  slot: () => Promise<number>;
  /** close_per_flow signed by the relayer key; resolves with its signature once confirmed */
  close: (b: PublicKey) => Promise<string>;
  /** buffers a flow of this process (or its spare) holds now */
  live: () => ReadonlySet<string>;
  minAgeSlots: number;
  log?: (line: string) => void;
}

export interface ReapResult { closed: number; lamports: number; live: number; young: number; failed: number }

export async function reapOrphans(d: ReaperDeps): Promise<ReapResult> {
  const r: ReapResult = { closed: 0, lamports: 0, live: 0, young: 0, failed: 0 };
  const list = await d.listBuffers();
  if (list.length === 0) return r;
  const now = await d.slot();
  for (const { pubkey, lamports } of list) {
    if (d.live().has(pubkey.toBase58())) { r.live++; continue; }
    const at = await d.createdSlot(pubkey).catch(() => null);
    if (at === null || now - at < d.minAgeSlots) { r.young++; continue; }
    try {
      await d.close(pubkey);
      r.closed++; r.lamports += lamports;
    } catch (e) {
      r.failed++;
      d.log?.(`reaper: close failed: ${(e as Error).message.split('\n')[0].slice(0, 120)}`);
    }
  }
  if (r.closed || r.failed) d.log?.(`reaper: closed ${r.closed} orphan buffers (${r.lamports} lamports back), ${r.failed} failed`);
  return r;
}
