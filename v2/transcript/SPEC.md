# p01-transcript-v2: specification

Status: WP3 deliverable (2026-09-23), moved to the quartic extension and 20 grinding bits by the ext4 lane (2026-11-03; reasons in the run's FRONTIER.md: F_p^3 caps the quantum line near 66 bits, F_p^4 with q = 61 and g = 20 reaches the SHA-256 ceiling 85.33). Consumed by WP4 (`compact_v2`), WP6 (verifier v2 program) and WP9 (clients). Any change to a byte below changes every proof, so the vectors in `tests/data/py_vectors.rs` pin it.

Notation: `H` = SHA-256. `‖` = concatenation. `u8(x)`, `u16le(x)`, `u32le(x)`, `u64le(x)` = little-endian integers. `p = 2^64 - 2^32 + 1`. The extension field is `F_p^4 = F_p[x]/(x^4 - 7)` (crate `p01-ext4`, the alias `Ext` of this crate), encoded as four canonical u64le limbs c0 ‖ c1 ‖ c2 ‖ c3 (32 bytes).

## 1. Statement digest (salted, bound to the submitter)

```
digest = H( "P01/v2/statement"            (16 bytes, ASCII)
          ‖ u16le(version) ‖ u16le(air_id) ‖ u16le(circuit_id)
          ‖ deployment[32]                  the consuming program id (or any 32-byte deployment domain)
          ‖ submitter[32]                   the key that must sign the transaction that consumes the proof
          ‖ salt[32]
          ‖ u32le(n) ‖ pi_0 ‖ … ‖ pi_{n-1} ) each pi_i = u64le, canonical (< p); any value >= p is refused
```

- The submitter binding closes the copy class of audit F05 / F55 / F70: a proof is valid only for the transcript seeded by its own digest, and the verifier recomputes the digest with the actual signer. A copier who submits the same bytes under another key gets a different digest, hence different challenges and different query positions, and the proof fails.
- The deployment field stops a proof made for one deployment (devnet program, test program) from being accepted by another.
- The salt is chosen by the prover and published with the proof; it keeps two statements with equal public inputs from having equal digests.
- Public inputs must be canonical (audit F28): `statement_digest` returns an error instead of reducing.

## 2. Transcript state

```
s = H( 0x01 ‖ "P01/v2/fiat-shamir" (18 bytes) ‖ digest[32] )
```

Absorb (one protocol step at a time):

```
absorb(step, round, data):  s = H( 0x02 ‖ s ‖ u8(step) ‖ u32le(round) ‖ u64le(len(data)) ‖ data )
```

Challenge stream at `(step, round)`: blocks `b_j = H( 0x03 ‖ s ‖ u8(step) ‖ u32le(round) ‖ u32le(j) )`, `j = 0, 1, …`; each block gives four chunks `u64le(b_j[0..8]), …, u64le(b_j[24..32])`, consumed in order. When the challenge is complete, with `J` blocks used:

```
s = H( 0x04 ‖ s ‖ u8(step) ‖ u32le(round) ‖ u32le(J) )
```

## 3. Samplers (no modulo bias, audit F52)

- **Base field element:** take the next chunk `v`; accept iff `v < p`, else take the next chunk. Uniform on F_p. The rejection probability per chunk is (2^32 - 1)/2^64 ≈ 2^-32. `v mod p` is never used.
- **Extension element:** four base elements, in the order c0, c1, c2, c3. Uniform on F_p^4 (|F_p^4| = p^4 ≈ 2^256).
- **Out-of-domain point z:** an extension element; if c1 = c2 = c3 = 0 (z in the base field, hence possibly in the trace or evaluation domain), draw another from the same stream. Uniform on F_p^4 \ F_p.
- **Batch coefficients (audit F02):** every coefficient is its own independent extension element. None is fixed at 1 and none is a power of another.
- **Index in [0, n), n >= 1:** `r = 2^64 mod n`; accept `v` iff `v < 2^64 - r`; the index is `v mod n`. For n a power of two, `r = 0` and nothing is rejected. Query positions are drawn with replacement, in order.

## 4. Grinding (proof of work, 20 bits: `GRINDING_BITS_V2`)

```
work(nonce) = H( 0x05 ‖ s ‖ u8(bits) ‖ u64le(nonce) )
```

Valid iff the first `bits` bits of `work` are zero (bit order: byte 0 first, most significant bit first). The prover searches `nonce = 0, 1, 2, …`. After the check, `absorb(GRINDING, 0, u64le(nonce))`. Grinding sits after the FRI final polynomial and before the query positions, so it multiplies the cost of re-rolling the query phase only.

## 5. Protocol steps and their order

| id | step | kind | round | data |
|---|---|---|---|---|
| 0x10 | TRACE_COMMIT | absorb | 0 | trace commitment (root or Merkle cap), `commitment_bytes` long |
| 0x11 | COMPOSITION_COEFFS | challenge | 0 | `num_composition_coeffs` extension elements |
| 0x12 | QUOTIENT_COMMIT | absorb | 0 | quotient commitment |
| 0x13 | OOD_POINT | challenge | 0 | z, extension, not in F_p |
| 0x14 | OOD_EVALS | absorb | 0 | `num_ood_evals` canonical extension elements (32 bytes each) |
| 0x15 | DEEP_COEFFS | challenge | 0 | `num_deep_coeffs` extension elements |
| 0x16 | FRI_LAYER_COMMIT | absorb | layer i | layer-i commitment |
| 0x17 | FRI_FOLD | challenge | layer i | beta_i, extension |
| 0x18 | FRI_FINAL_POLY | absorb | 0 | `fri_final_poly_len` canonical extension coefficients |
| 0x19 | GRINDING | pow + absorb | 0 | u64le(nonce) |
| 0x1A | QUERY_POSITIONS | challenge | 0 | `num_queries` indices in [0, `lde_domain_size`) |

Steps 0x16/0x17 repeat for i = 0 … `num_fri_layers - 1`. `StarkTranscript` enforces this order and every length at run time: a challenge cannot be drawn before everything it depends on has been absorbed (audit F52: z is drawn after the quotient commitment and after the composition coefficients, and every challenge depends on every earlier absorb). The composition coefficients are drawn after the trace commitment only, so they do not depend on the quotient commitment, as in any STARK; z is drawn from F_p^4, so re-rolling the quotient commitment to steer z onto chosen points costs about |F_p^4| / (number of chosen points) draws, not 2^64 / 4096 as in v1.

Encoding of absorbed field data is checked: an extension element whose limb is >= p is refused, not reduced.

## 6. Hash backend

`Sha256` is a trait with one function, `hashv(parts: &[&[u8]]) -> [u8; 32]`, which is exactly the shape of the Solana `sol_sha256` syscall. The crate provides `Sha2Backend` (feature `sha2`, default on) for the prover, wasm32 and tests; an SBF verifier implements the trait over the syscall and builds with `default-features = false`. The crate is `#![no_std]`, has no heap, no floating point and no randomness; the only loop without a fixed bound is the prover's nonce search.
