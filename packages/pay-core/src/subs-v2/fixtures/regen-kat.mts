/**
 * Regenerates p2-note-kat.json's envelope fields from the native code (p01-vjs native.rs, through the v2 wasm) after
 * decision 92: the envelope owner absorbs the merchant's Ed25519 key in its 5 statement limbs (pk_m) where o_M was.
 * The other fields (sk, nk, d, beta, owner, psi, r, rho, v, a, idx, g, era) are kept. Run:
 *   npx tsx packages/pay-core/src/subs-v2/fixtures/regen-kat.mts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadV2WasmInline } from '../../../../pool-core/src/prover/inlineWasm.ts';
import { NoteHashes } from '../../../../pool-core/src/hashes.ts';
import { bytesToFelts, feltsToBytes } from '../../../../pool-core/src/felt.ts';

const here = dirname(fileURLToPath(import.meta.url));
const path = join(here, 'p2-note-kat.json');
const kat = JSON.parse(readFileSync(path, 'utf8')) as { cases: Record<string, unknown>[] };
const h = new NoteHashes(loadV2WasmInline());
const B = (a: unknown) => feltsToBytes((a as string[]).map((x) => BigInt(x)));
const S = (b: Uint8Array) => bytesToFelts(b).map((x) => x.toString());
const M56 = (1n << 56n) - 1n;
for (const c of kat.cases) {
  const oM = (c.o_m as string[] | undefined)?.map((x) => BigInt(x)) ?? (c.pk_m as string[]).slice(0, 4).map((x) => BigInt(x));
  const pkM = [...oM.map((x) => x & M56), oM[0] & 0xffff_ffffn];
  delete c.o_m;
  c.pk_m = pkM.map((x) => x.toString());
  const env = h.envOwner(B(c.owner), feltsToBytes(pkM), BigInt(c.t_due as string));
  c.env_owner = S(env);
  const x = h.noteX(env, B(c.psi), B(c.r));
  c.x = S(x);
  const leaf = h.leaf(BigInt(c.v as string), BigInt(c.a as string), 4n, B(c.rho), x, B(c.r));
  c.leaf = S(leaf);
  c.nf_claim = S(h.nullifierOfLeaf(leaf, B(c.rho), B(c.psi), BigInt(c.idx as string), BigInt(c.g as string), BigInt(c.era as string)));
}
writeFileSync(path, JSON.stringify(kat).replace('{"cases":[', '{\n"cases": [\n').replace(/\},\{"case"/g, '},\n{"case"').replace(/\]\}$/, '\n]\n}\n'));
console.log(`rewrote ${kat.cases.length} cases`);
