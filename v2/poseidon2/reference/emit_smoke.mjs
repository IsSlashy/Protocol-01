// Smoke test for the emitter: a BigInt Poseidon2 built ONLY from the emitted JSON must
// reproduce the Horizen Labs KAT and ZEROS_V2[1]. Usage: node emit_smoke.mjs constants.json
import { readFileSync } from "node:fs";
const c = JSON.parse(readFileSync(process.argv[2], "utf8"));
const P = BigInt(c.p_decimal), B = (h) => BigInt(h);
const M4 = [[5n, 7n, 1n, 3n], [4n, 6n, 1n, 1n], [1n, 3n, 5n, 7n], [1n, 1n, 4n, 6n]];
const ext = (s) => { const y = s.map((_, i) => { const b = i >> 2, r = i & 3; let a = 0n; for (let j = 0; j < 4; j++) a += M4[r][j] * s[4 * b + j]; return a; });
  return y.map((v, i) => (v + y[i % 4] + y[4 + (i % 4)] + y[8 + (i % 4)]) % P); };
const pw7 = (x) => { let r = 1n; for (let i = 0; i < 7; i++) r = (r * x) % P; return r; };
function perm(s) { s = ext(s.map((x) => x % P));
  for (const rc of c.ext_init) s = ext(s.map((x, i) => pw7((x + B(rc[i])) % P)));
  const d = c.diag_m_1.map(B);
  for (const k of c.internal) { s[0] = pw7((s[0] + B(k)) % P); const sum = s.reduce((a, b) => a + b, 0n); s = s.map((x, i) => (x * d[i] + sum) % P); }
  for (const rc of c.ext_final) s = ext(s.map((x, i) => pw7((x + B(rc[i])) % P)));
  return s; }
const kat = perm([...Array(12).keys()].map(BigInt));
const ok1 = kat[0] === 0x01eaef96bdf1c0c1n && kat[11] === 0x6a50450ddf85a6edn;
const iv = [B(c.domain_tag), BigInt(c.domains.merkle_node), 8n, BigInt(c.modes.fixed)];
const z1 = perm([0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, ...iv]).slice(0, 4);
const ok2 = z1.every((v, i) => v === B(c.zeros_v2[1][i]));
// Scalars: the JSON's own shape must agree with its scalar fields, and (if the TypeScript file
// is given as the 2nd argument) every TypeScript scalar export must equal the JSON value.
const shape = c.width === 12 && c.diag_m_1.length === c.width && c.rounds_f === 8 && c.rounds_p === 22 &&
  c.ext_init.length + c.ext_final.length === c.rounds_f && c.internal.length === c.rounds_p &&
  c.tree_depth === 22 && c.zeros_v2.length === c.tree_depth + 1 && P === 0xFFFFFFFF00000001n &&
  c.modes.fixed === 0 && c.modes.sponge === 1 && c.domains.nullifier === 1 && c.domains.merkle_node === 2 &&
  c.domains.pool_tag === 3 && c.domains.generic === 4;
let ts = true;
if (process.argv[3]) {
  const t = readFileSync(process.argv[3], "utf8").split(String.fromCharCode(13)).join("");
  const get = (n) => { const m = t.match(new RegExp(`^export const ${n} = ([0-9]+)n?;$`, "m")); return m ? BigInt(m[1]) : null; };
  const want = { P2_WIDTH: c.width, P2_ROUNDS_F: c.rounds_f, P2_ROUNDS_P: c.rounds_p, P2_P: P, MODE_FIXED: c.modes.fixed,
    MODE_SPONGE: c.modes.sponge, DOMAIN_NULLIFIER: c.domains.nullifier, DOMAIN_MERKLE_NODE: c.domains.merkle_node,
    DOMAIN_POOL_TAG: c.domains.pool_tag, DOMAIN_GENERIC: c.domains.generic, TREE_DEPTH: c.tree_depth };
  for (const [k, v] of Object.entries(want)) if (get(k) !== BigInt(v)) { ts = false; console.log(`TypeScript ${k} = ${get(k)}, JSON ${v}`); }
  // Round 3 (verifier mutants V60/V61): each TypeScript ARRAY, found by its name, must equal the
  // JSON array of the matching key (a name swap with the values left in place is caught).
  const arr = (n) => { const m = t.match(new RegExp(`^export const ${n}\\b[^=]*=`, "m")); if (!m) return null;
    let i = t.indexOf("[", m.index + m[0].length), d = 0, j = i;
    for (; j < t.length; j++) { if (t[j] === "[") d++; else if (t[j] === "]" && --d === 0) break; }
    return (t.slice(i, j + 1).match(/0x[0-9a-f]+n/g) || []).map((x) => BigInt(x.slice(0, -1))); };
  const flat = (v) => v.flat().map(B);
  const arrays = { P2_DIAG_M_1: c.diag_m_1, P2_EXT_INIT: c.ext_init, P2_INTERNAL: c.internal, P2_EXT_FINAL: c.ext_final, ZEROS_V2: c.zeros_v2 };
  for (const [k, v] of Object.entries(arrays)) { const a = arr(k), w = flat(v);
    if (!a || a.length !== w.length || a.some((x, i) => x !== w[i])) { ts = false; console.log(`TypeScript array ${k} != JSON`); } }
}
console.log(`HL KAT from emitted JSON: ${ok1}; ZEROS_V2[1] = node(0,0) from emitted JSON: ${ok2}; JSON scalars: ${shape}; TypeScript scalars = JSON: ${ts}`);
process.exit(ok1 && ok2 && shape && ts ? 0 : 1);
