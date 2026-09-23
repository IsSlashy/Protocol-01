# p01-poseidon2 specification (protocol v2, WP2)

This file is the specification. `src/` (Rust) and `reference/p2_ref.py` (Python) are two
independent implementations of it, and `tests/python_vectors.rs` checks that they agree.

## Field and permutation

- Field: Goldilocks, p = 2^64 - 2^32 + 1. Every element is a canonical `u64` in [0, p).
- Permutation: Poseidon2 (Grassi, Khovratovich, Schofnegger, AFRICACRYPT 2023, eprint 2023/323),
  width t = 12, S-box x^7, R_F = 8 full rounds (4 + 4), R_P = 22 partial rounds.
- External layer M_E = circ(2·M4, M4, M4) with M4 = [[5,7,1,3],[4,6,1,1],[1,3,5,7],[1,1,4,6]].
  M_E is applied once before round 1.
- Internal layer M_I = J + diag(μ_i − 1), J the all-ones matrix.
- Round constants and μ − 1: Horizen Labs instance `POSEIDON2_GOLDILOCKS_12_PARAMS`,
  https://github.com/HorizenLabs/poseidon2 commit 055bde3f4782731ba5f5ce5888a440a94327eaf3,
  regenerated from `poseidon2_rust_params.sage` (Grain LFSR, init (field=1, sbox=0, n=64, t=12,
  R_F=8, R_P=22)); the internal diagonal is Grain draw #9 (draws 1-8 fail the minimal-polynomial
  condition).
- Round order: x ← M_E·x; 4 × [x ← x + c_r; x_i ← x_i^7 for all i; x ← M_E·x];
  22 × [x_0 ← (x_0 + c_r)^7; x ← M_I·x]; 4 × [x ← x + c_r; x_i ← x_i^7; x ← M_E·x].

## State layout

`state[0..8]` is the rate, `state[8..12]` is the capacity. Outputs are always `state[0..4]`.

## Domain separation (capacity IV)

`IV(domain, len, mode) = [DOMAIN_TAG, domain, len, mode]` with
`DOMAIN_TAG = u64::from_le_bytes(*b"p01v2-P2") = 0x32502d3276313070` (< p, no reduction).

| mode | value | meaning |
|---|---|---|
| FIXED  | 0 | one permutation, 8 input felts, no padding |
| SPONGE | 1 | variable length, 10* padding, length bound in the IV |

| domain | id | mode |
|---|---|---|
| NULLIFIER   | 1 | FIXED |
| MERKLE_NODE | 2 | FIXED |
| POOL_TAG    | 3 | SPONGE |
| GENERIC     | 4 | SPONGE |
| application | 256 ≤ id < p | SPONGE |

Ids 0 and 5..=255 are reserved. FIXED mode always takes exactly 8 felts, so its IV has len = 8.

The table is enforced by the Rust API: `iv(domain, len, mode)` returns `Some` only for
(NULLIFIER or MERKLE_NODE, len = 8, FIXED) and (POOL_TAG, GENERIC or an application id, len < p,
SPONGE) (round 3); `Domain::sponge()` refuses 0, 1, 2, 5..=255 and ids >= p. The sponge
`hash_elements(domain, m)` takes its IV from `iv(domain, len, SPONGE)`, so it refuses NULLIFIER and
MERKLE_NODE with `HashError::FixedOnlyDomain` (gate WP2+WP3, 2026-09-23: round 3 still built the
sponge IV unchecked and returned a digest for them). The only public FIXED-mode functions are the
three constructions below; there is no public fixed mode with a caller-chosen capacity.
`tests/public_api.rs` lists every public item of the crate, so a new public route fails a test.
This is misuse resistance for Rust callers, not a boundary: the permutation is public.

Canonical inputs only. Every value that enters the state through a hashing or decoding entry point
must be < p; nothing is reduced silently, because the permutation would map `x` and `x + p` to the
same state. In the Rust API, these are the hashing / decoding entry points and they refuse a value
>= p: `Digest::from_limbs` / `from_bytes` return `None` for any limb >= p; the sponge returns
`NonCanonical { index }` with the lowest offending index (after the domain check above); `iv()` returns `None` for `len >= p`. The
fixed-mode constructions take only `Digest` / `PoolTag` values, canonical by construction.

Exceptions (round 3), which are not hashing entry points:
- the raw permutation `permute` / `permute_with` is defined on residues: a lane `x >= p` acts as
  `x mod p` (`permute([p, 0, ..]) == permute([0, 0, ..])`). Code that passes untrusted `u64`
  values to it directly must check them first;
- the field helpers: `canonical`, `reduce128`, `mul`, `pow7` are total (any input, canonical
  residue out); `add` and `sub` require canonical inputs, checked by `debug_assert!` in debug
  builds only.

## Constructions

- Fixed: `F(cap[4], a[4], b[4]) = P2([a, b, cap])[0..4]`.
- Nullifier (DESIGN-V2 §1): `N = F(IV(NULLIFIER, 8, FIXED), s, ρ)`.
- Commitment: `C = F(pool_tag, N, r)` (the capacity carries the pool tag, as in DESIGN-V2 §1).
  A pool tag is a sponge output, so it equals a fixed IV only with a preimage of the sponge. The
  Rust API enforces that the capacity is a pool tag: `commitment()` takes a `PoolTag`, and
  `pool_tag()` is its only constructor (no public field, `From`, decoder or `Default`).
  **For WP5 / WP8:** in C7v2 the pool tag is a public input (DESIGN-V2). The circuit alone does not
  stop a prover from choosing a pool tag equal to a fixed-mode IV (then `C = N`) or to another
  pool's tag, so the program must check that the public `pool_tag` equals the tag stored for the
  pool, byte for byte, before it accepts the proof.
- Merkle node: `node(L, R) = F(IV(MERKLE_NODE, 8, FIXED), L, R)`.
- Sponge `S(domain, m[0..n])`: pad `m ‖ 1 ‖ 0*` to a multiple of 8 (always at least one felt of
  padding, so n = 8 costs two permutations); state = `[0; 8] ‖ IV(domain, n, SPONGE)`; for each
  block: `state[0..8] += block` (field addition), then permute; output `state[0..4]`.
- Pool tag: `S(POOL_TAG, u32 limbs of the 32-byte pool id, little-endian, 8 felts)`.

## Digest and encoding

A digest is 4 canonical felts (256 bits). Bytes: 4 × u64 little-endian, 32 bytes; decoding rejects
any limb ≥ p (no silent reduction).

## Tree

Depth D = 22. `ZEROS_V2[0] = [0, 0, 0, 0]`, `ZEROS_V2[i+1] = node(ZEROS_V2[i], ZEROS_V2[i])`,
i = 0..21 (23 entries). The leaf at index `k` sits at bit `k_i` of level i: bit 0 → current node
is the left child.
