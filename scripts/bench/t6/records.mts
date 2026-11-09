/**
 * T6 item 8 (frontier run 2026-11-03, lane t6): record-body forensics, the generator. OFFLINE: no network, no key file.
 *
 * Builds N output records of every kind the wallet writes, with the real builders of pool-core (records.ts
 * buildRecord, staticAddr.ts buildStaticRecord) and the platform CSPRNG, and writes them as raw 1,344-byte rows, one
 * file per kind, for a statistical pass that looks for anything telling one kind, flow, wallet or version from another
 * (the analysis is outside the repository: frontier-2026-11-03/logs/run2/t6/analysis/records_forensics.py).
 * The chain stores exactly these bytes (the last two write_chunk transactions of a flow carry them), so the bytes a
 * chain reader sees are the ones built here.
 *
 * Kinds (records.ts RecordSpec, staticAddr.ts):
 *   filler, self-everlasting, self-recoverable (with and without its value), request (with the amount under the
 *   request's own pad, as every payer writes it since decision 79), claim-recoverable, static (a payment to a Styx
 *   address, a real X-Wing encapsulation to that address's key and a ChaCha20-Poly1305 body).
 * Worst cases on purpose: one wallet secret, one request secret and one static address for all records of a kind, and
 * the same value in every record, so a pad or key reuse would show as repeated bytes.
 *
 * Usage: tsx scripts/bench/t6/records.mts <outDir> [N=4000]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildRecord, type RecordSpec } from '../../../packages/pool-core/src/records.ts';
import { buildStaticRecord, staticKeys } from '../../../packages/pool-core/src/staticAddr.ts';
import { freshRequestSecret } from '../../../packages/pool-core/src/notes.ts';
import { newMasterSecret } from '../../../packages/pool-core/src/keys.ts';
import { platformCsprng, randomBytes } from '../../../packages/pool-core/src/rng.ts';
import { RECORD_BYTES } from '../../../packages/pool-core/src/constants.ts';

export const KINDS = ['filler', 'self-everlasting', 'self-recoverable-v', 'self-recoverable', 'request', 'claim-recoverable', 'static'] as const;
export type Kind = (typeof KINDS)[number];

/** One builder per kind, its secrets drawn once (the worst case: every record of the kind shares them). */
export function builderOf(kind: Kind): () => Uint8Array {
  const rng = platformCsprng;
  const self = randomBytes(rng, 32);
  const S = freshRequestSecret(rng);
  const ms = newMasterSecret(rng);
  const pk = staticKeys(ms, 1).pk;
  const pool = randomBytes(rng, 32);
  let k = 0;
  return () => {
    const nf1 = randomBytes(rng, 32);
    const j = k & 1;
    const i = (k >> 1) % 3;
    k++;
    let spec: RecordSpec;
    switch (kind) {
      case 'filler': spec = { kind: 'filler' }; break;
      case 'self-everlasting': spec = { kind: 'self-everlasting' }; break;
      case 'self-recoverable-v': spec = { kind: 'self-recoverable', self, nf1, j, i, v: 123_456_789n }; break;
      case 'self-recoverable': spec = { kind: 'self-recoverable', self, nf1, j, i }; break;
      case 'request': spec = { kind: 'request', S, nf1, j, i, openAmount: 200_000_000n }; break;
      case 'claim-recoverable': spec = { kind: 'claim-recoverable', self, nf1, i, seed: randomBytes(rng, 16), v: 50_000_000n, tExp: 123_456n }; break;
      case 'static':
        return buildStaticRecord({ d: 1, o: randomBytes(rng, 32), pk }, { nf1, j, cm: randomBytes(rng, 32), pool, v: 200_000_000n, psi: randomBytes(rng, 64), r: randomBytes(rng, 64) }, rng);
    }
    return buildRecord(spec, rng);
  };
}

export function generate(kind: Kind, n: number): Uint8Array {
  const out = new Uint8Array(n * RECORD_BYTES);
  const next = builderOf(kind);
  for (let r = 0; r < n; r++) {
    const rec = next();
    if (rec.length !== RECORD_BYTES) throw new Error(`${kind}: record of ${rec.length} bytes`);
    out.set(rec, r * RECORD_BYTES);
  }
  return out;
}

const isMain = process.argv[1] && /records\.mts$/.test(process.argv[1].replace(/\\/g, '/'));
if (isMain) {
  const outDir = process.argv[2];
  const n = Number(process.argv[3] ?? '4000');
  if (!outDir || !Number.isSafeInteger(n) || n < 1) {
    console.error('usage: tsx scripts/bench/t6/records.mts <outDir> [N]');
    process.exit(2);
  }
  mkdirSync(outDir, { recursive: true });
  const summary: Record<string, { n: number; ms: number }> = {};
  for (const kind of KINDS) {
    const t0 = performance.now();
    const bytes = generate(kind, n);
    writeFileSync(join(outDir, `records-${kind}.bin`), bytes);
    summary[kind] = { n, ms: Math.round(performance.now() - t0) };
    console.log(`${kind}: ${n} records, ${summary[kind].ms} ms`);
  }
  writeFileSync(join(outDir, 'records-summary.json'), JSON.stringify({ recordBytes: RECORD_BYTES, kinds: summary, node: process.version }, null, 1));
}
