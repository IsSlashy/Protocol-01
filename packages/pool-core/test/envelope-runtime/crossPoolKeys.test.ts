/**
 * v1-envelopes code lane (2026-11-30), item 5: the same 24 words opened in the classic pool (src, wasm/) and in the
 * envelope pool (envelope-runtime/src, envelope-runtime/wasm/) give the same public values. Each value is computed
 * with that pool's own modules and its own WASM blob, as each wallet computes it:
 * - static address d: o = owner(nk, d, betaStatic(ms, d)) and the X-Wing key of xwingSeed(ms, d) (wallet/core.ts:1309-1319);
 * - the x of recoverable deposit #i, sent in clear in the deposit instruction (wallet/core.ts:347-354, 1086);
 * - the owner o of recoverable request #i (wallet/core.ts:370).
 * The two wallets keep separate stores (apps/web lib/v2/live/PayV2Live.tsx:50-56 and envelope-runtime/.../PayV2Live.tsx:56-63),
 * so both index counters start at 0.
 */
import { describe, expect, it } from 'vitest';
import { platformCsprng } from '../../src/rng.js';
import { toHex } from '../../src/felt.js';
import { loadV2WasmNode } from '../../src/prover/nodeWasm.js';
import { NoteHashes as ClassicHashes } from '../../src/hashes.js';
import * as ck from '../../src/keys.js';
import { depositX as classicDepositX } from '../../src/notes.js';
import { encodeStatic as classicEncode, staticKeys as classicStatic } from '../../src/staticAddr.js';
import { NoteHashes as EnvelopeHashes } from '../../envelope-runtime/src/hashes.js';
import * as ek from '../../envelope-runtime/src/keys.js';
import { depositX as envelopeDepositX } from '../../envelope-runtime/src/notes.js';
import { encodeStatic as envelopeEncode, staticKeys as envelopeStatic } from '../../envelope-runtime/src/staticAddr.js';
import { loadEnvelopeWasm } from './envelopeWasm.js';

type Side = {
  keys: typeof ck;
  h: { nk(sk: Uint8Array): Uint8Array; owner(nk: Uint8Array, d: bigint, beta: Uint8Array): Uint8Array };
  depositX: typeof classicDepositX;
  staticKeys: typeof classicStatic;
  encode: typeof classicEncode;
};

function publicValues(s: Side, words: string[]) {
  const ms = s.keys.msFromWords(words);
  const nk = s.h.nk(s.keys.deriveKeys(ms).sk);
  const out: Record<string, string> = {};
  for (const d of [1, 2]) {
    const o = s.h.owner(nk, BigInt(d), s.keys.betaStatic(ms, d));
    out[`static${d}`] = s.encode({ d, o, pk: s.staticKeys(ms, d).pk });
  }
  for (const i of [0n, 1n, 5n]) {
    const { psi, r } = s.keys.depI(ms, i);
    // depositX's NoteHashes parameter: both copies call the same wasm entry points
    out[`depositX${i}`] = toHex(s.depositX(s.h as never, nk, 0n, s.keys.betaI(ms, i), psi, r).x);
    out[`requestO${i}`] = toHex(s.h.owner(nk, 0n, s.keys.betaI(ms, i)));
  }
  return out;
}

describe('the same words in the classic pool and in the envelope pool', () => {
  it('give the same static addresses, the same public deposit x and the same request owners', () => {
    const classic: Side = { keys: ck, h: new ClassicHashes(loadV2WasmNode()), depositX: classicDepositX, staticKeys: classicStatic, encode: classicEncode };
    const envelope = { keys: ek, h: new EnvelopeHashes(loadEnvelopeWasm()), depositX: envelopeDepositX, staticKeys: envelopeStatic, encode: envelopeEncode } as unknown as Side;
    const words = ck.wordsOf(ck.newMasterSecret(platformCsprng));
    const a = publicValues(classic, words);
    const b = publicValues(envelope, words);
    const same = Object.keys(a).filter(k => a[k] === b[k]);
    console.log('CROSS-POOL ' + JSON.stringify({ same, differ: Object.keys(a).filter(k => a[k] !== b[k]) }));
    expect(same).toEqual(Object.keys(a));
    // a fresh device secret (the plug-and-play balance without typed words) shares nothing
    const other = publicValues(envelope, ek.wordsOf(ek.newMasterSecret(platformCsprng)));
    expect(Object.keys(a).filter(k => a[k] === other[k])).toEqual([]);
  });
});
