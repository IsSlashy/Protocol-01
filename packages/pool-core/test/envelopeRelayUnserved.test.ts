/**
 * Audit 2026-12-04 (R-1, R-3), at the level of the service the envelope worker runs (server/main.ts sets
 * requireEnvelopeProfile from P01_V2_REQUIRE_ENVELOPE_PROFILE): migrate and sweep requests are answered with the
 * fixed ack and then refused as "not served", before any admission. Nothing reaches the queue, no outcome feeds the
 * breaker or the day's loss, so more failing requests than the breaker's threshold leave payments unshed.
 */
import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { createService } from '../src/relayer/service.js';
import { ACK_BYTES } from '../src/relayer/index.js';
import { DEFAULT_ABUSE } from '../src/relayer/guards.js';
import { encodeMigration, encodeSweep } from '../src/migrate.js';
import { platformCsprng, randomBytes } from '../src/rng.js';

const rb = (n: number) => randomBytes(platformCsprng, n);
const base = { rpcUrls: ['http://127.0.0.1:9'], era: 0n, firstSlot: 0, epochSlots: 750, bufferRentLamports: 0, tickMs: 0, reapEveryMs: 0, mirrorRaw: async () => null };

/** R-3's request: a well-formed migration with no upload, which can only fail on chain */
const emptyMigration = () => encodeMigration({
  pool: { denomination: 1_000_000_000n, pool: Keypair.generate().publicKey, tree: Keypair.generate().publicKey },
  c7Buffer: Keypair.generate().publicKey, uploads: [],
  args: { nullifier: rb(32), merkleRoot: rb(32), subtreeRoot: 0n, siblings: [], directions: [], era: 0n, x: rb(32) },
});

describe('an envelope relay serves neither migrate nor sweep (audit 2026-12-04 R-1, R-3)', () => {
  it('more requests of each than the breaker threshold: each acked, each "not served", none admitted, breaker closed, no loss counted', async () => {
    const n = DEFAULT_ABUSE.breaker.failures + 1;
    const lines: string[] = [];
    const svc = createService({ ...base, signer: Keypair.generate(), requireEnvelopeProfile: true, log: (l) => lines.push(l) });
    try {
      const acks = await Promise.all([
        ...Array.from({ length: n }, (_, i) => svc.relayer.migrate(`10.0.0.${i}`, emptyMigration())),
        ...Array.from({ length: n }, (_, i) => svc.relayer.sweep(`10.0.1.${i}`, encodeSweep({ era: 0n, x: rb(32) }))),
      ]);
      // the answer is the same fixed ack as for a served request: the refusal is not visible to the sender
      for (const a of acks) expect(a.length).toBe(ACK_BYTES);
      await svc.relayer.idle();
      expect(lines.filter((l) => l === 'refused: migration not served')).toHaveLength(n);
      expect(lines.filter((l) => l === 'refused: sweep not served')).toHaveLength(n);
      expect(lines.filter((l) => /^(shed|migration failed|sweep failed|error):/.test(l))).toEqual([]);
      const c = svc.relayer.counters();
      expect(c.received).toBe(2 * n);
      // adm.admit queues every job it takes (maxQueuedSeen) and adm.outcome counts every end (landed, failed)
      expect(c.maxQueuedSeen).toBe(0);
      expect(c.flows).toEqual({ started: 0, landed: 0, failed: 0, txCut: 0 });
      expect(c.breakerOpen).toBe(false);
      expect(c.shed.breaker).toBe(0);
      expect(c.lossToday).toBe(0n);
      expect(c.floatCommitted).toBe(0n);
    } finally { svc.stop(); }
  });
});
