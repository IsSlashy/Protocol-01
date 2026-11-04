# p01-compact-v2: specification

Status: WP4 and WP4b implemented, revision 5, 2026-09-27; revision 6 (lane ext4 of the frontier run, 2026-11-03 to 11-04) moves the format to F_p^4 and profile V61. Nothing here is deployed. The crate compiles for the host, `x86_64-unknown-none` and `wasm32-unknown-unknown`, it is a member of the `v2/` workspace, and its tests run (§17 for WP4, §20 for WP4b). This file is the contract for WP5 (the AIRs), WP6 (the verifier-v2 program), WP7 (the hiding evidence) and WP9 (the clients). Any change to a byte below changes every proof.

**What revision 2 changes.** The hiding analysis of 2026-09-23 found that DESIGN-V2 and revision 1 of this spec copied v1's lift and randomizer columns. With them, v2 would inherit v1's limit: the whole view is identically distributed only outside a rank-condition event, so the defensible v1 statement is a statistical distance (2^-52.92 per certified proof), never an equality. Revision 2 adopts the construction of Haböck and Al Kindi, IACR ePrint 2024/1037 (HK24), §4.1: a randomized quotient split, a FRI mask polynomial opened only at the FRI query points, at least 150 mask rows per constrained column, no next-row openings, and salted Merkle leaves. §12 states the resulting theorem, its assumptions, the counts, the simulator and the random-oracle residual. The proof grows from 97,584 to 98,496 bytes and stays at 26 chunks.

**What revision 3 changes.** (1) Question Q12 is closed: option B, one two-point quotient per constrained column (founder decision 2026-09-23). The DEEP draw is 40 coefficients, L = 40, and the calculator models this format (§13). (2) The five findings of the adversarial review of revision 2 are applied: WP5's column rule (§16), the salt bullet of §12.6, the buffer-linkability sentence of §10, the 3 × 12 statements (§10, Q1), and two stale code comments. (3) The crate is implemented: the prover (feature `prover`, §6.4), the `no_std` allocation-free verifier core (fragments, `finalize`, `verify_proof`), a test AIR of this shape (feature `test-air`, never in a verifier or client build), and the tests of §17. Two interfaces moved: the AIR's prover half is `AirProver::composition_on_lde` (q on D0, which the prover interpolates and bounds), and the statement salt is drawn inside `prove` from the prover's `Csprng`, so no API takes a salt from its caller.

**What revision 4 changes.** The two verifiers of round 1 (2026-09-23) found checks that could be deleted with every test still green. Each is now covered by a test that fails on the defect it names (§17). (1) The FRI terminal check, the AIR identity inside `finalize` and `verify_proof`, and the circuit check of `finalize` each get an input that only they can refuse. (2) Every decoder refusal of audit F28 is tested at its offset, and a fragment refuses a FRI sibling sent as a non-canonical encoding of its honest value. (3) The chunk randomizers and the constrained columns' mask rows are tested at the level of `prove`: the trace, quotient and FRI commitments are recomputed from a replay of the documented draws, and perturbing only one group of draws moves the commitment that holds it. (4) One interface moved: `prove` draws the constrained columns' mask rows itself. The AIR declares its witness rows (`AirProver::WITNESS_ROWS`, at most 874), a `Trace` holds those rows only, and `prove` refuses an AIR that would leave fewer than 150 mask rows. So no API takes a mask value, a randomizer, a salt or a seed from its caller, as the rule of v1 (audit A8) requires. (5) A test-only fault path (`prover::prove_with_fault`, feature `test-air`) makes one step of the prover deviate while every other step stays honest. (6) Two wording corrections: which tests catch mutation M2 (§17), and the count of estimated inputs in `docs/SECURITY-LEVELS.md` (three, as A7 lists). (7) Three boundary tests that the break verifier listed without making them blocking: the FRI tree ids, the composition degree bound at exactly 7,681, and the prover's layer-5 degree check. (8) The gate of 2026-09-26 found three more changes that left every test green: the node tag set to 0x00 and the salt hashed after the values, each in the prover and the verifier alike, and the prover's refusal of non-zero public-input padding removed. A known-answer test now rebuilds every leaf, salt, node and cap of a real proof from raw SHA-256 and §4 alone (`tests/merkle_known_answers.rs`), and a test AIR that declares 13 public inputs under the spend circuit id makes `prove` refuse a spend statement whose padding is not zero (`tests/round_trip.rs`). No byte of the wire format and no check changed.

**What revision 5 changes (WP4b, 2026-09-27).** (1) The crate is generic over a shape descriptor (`shape::Shape`): the trace length, the constrained columns, the queries, the fragments, the public-input felts and the witness rows (plus the composition coefficients drawn, the output records the buffer carries, and the header and statement identifiers). Every other count and offset is derived once, and each profile pins its numbers with compile-time assertions (`params.rs`, `layout.rs`, `zk.rs`, `envelope.rs`, `test_air.rs`). (2) Profile R is the format of revision 4, byte for byte: `tests/profile_r_bytes.rs` holds eleven honest and faulty R proofs to the SHA-256 of the proofs the committed WP4 code made from the same witnesses and sources. (3) Profile V48 is added: the value join-split (VJS) shape of SPEC-DELTA-V2-VALUE §1.2 (founder decision D-V2), with w_c = 61 as WP5's placeholder and q following w_c by the calculator rule (48 below 64 columns, 49 from 64). §19 gives its parameters, layout, counts and calculator figures. (4) Profile V36 is pinned as the tested fallback of founder decision D-V19 (2026-09-27), used only if the WP10 latency gate fails with V48: the V48 descriptor with q = 36 in 6 fragments of 6, with its own header shape field and air id (3 and 3), §19.5. SPEC-DELTA-V2-VALUE gained this item while WP4b ran: the version the lane started from rejected V36 (§20). Its ninth design round then gave the last two of the 40 public-input felts a meaning (index 38 the tree index g, 39 the era; they had been padding), so the VJS-shaped test AIR fills all 40 slots, and the padding rule is tested on the shape's other test circuit (36 public inputs) and on the probe AIR of `tests/round_trip.rs` (§19.1, §20). (5) The one envelope change of founder decision D-V10: leased protocol-owned buffers beside the per-flow buffer, which stays as committed and always accepted (§10.1, `lease.rs`). (6) Every WP4 test runs on every pinned shape, the Merkle known answers are rebuilt for V48 and V36 with the unchanged leaf format, `tools/security-levels/tests/v2_format.rs` pins V48 and V36 and recomputes V48's q with the calculator, and the WP4 mutation set runs on the generic code with the WP4b mutants added (§20). Interfaces moved: the AIR names its shape (`AirV2::Shape`) and takes the shape's fixed-length arrays; a statement is a `PublicStatement<S>` (circuit id and limbs); `ProofView`, `verify_fragment`, `ProverInput` and the layout functions take the shape; a fragment may hold fewer queries than the others when q is not a multiple of the fragment count (V48 at q = 49: 9 fragments, the last with one query). `verify::finalize` checks what it checked; only its types are the shape's.

**What revision 6 changes (lane ext4, 2026-11-03 to 11-04; branch `feat/ext4-ceiling`).** The run's calculation (`FRONTIER.md` of the frontier run, §1 to §5) found that F_p^3 caps the quantum line near 66 bits whatever q is, because the field terms of the Johnson regime bind; F_p^4 lifts them above the query term, and the SHA-256 ceiling (128 classical, 256/3 = 85.33 quantum) is reached at q = 61 with g = 20. (1) The extension field is F_p^4 = F_p[x]/(x^4 - 7) (crate `p01-ext4`; `p01_transcript_v2::Ext` is the one alias every crate uses), encoded as 32 bytes, c0 ‖ c1 ‖ c2 ‖ c3, each canonical. Every challenge is in F_p^4, and the Galois closure of z has at most 4 points (§12.2). (2) Profile V61 replaces V48 as the shape of the value join-split: q = 61, g = 20, blowup 32, 16 fragments of 4 queries (the last with 1), header shape field 4, air id 4 (§2, §7, §8, §19.6). (3) Profiles R, V48 and V36 are retired: their descriptors, their tests and the profile-R byte identity (`tests/profile_r_bytes.rs`, which pinned F_p^3 proofs) are removed from the crate. Their text stays below as the record of what WP4 and WP4b built and measured. (4) The VJS AIR's constraints are unchanged. Only `WITNESS_ROWS` (3,844 = n - 252) and the idle slots move; phase 2 is split across 4 transactions by measured compute units (§9, §11). (5) Sections 3 to 6, 9, 10 and 12.4 to 12.7 describe the construction and keep profile R's numbers as revision 5 wrote them; read F_p^3 as F_p^4, 24 bytes as 32, and the closure factor 3 as 4. The live numbers are in §2, §7, §8, §11, §12.3, §13 and §19.6.

Tags: [M] measured, with its source · [D] derived by arithmetic from [M] values · [E] estimate · [WP5] a placeholder the AIR work must confirm.

Sources: DESIGN-V2 (profile R, uniform envelope), `v2/ext3` (F_p^3), `v2/transcript/SPEC.md` (Fiat-Shamir, statement digest), `v2/poseidon2/SPEC.md` (note-tree hash), the WP0f report (SBF primitive costs), v1 `stark/src/compact.rs` and `programs/p01_stark_verifier/src/*` (what is reused), `docs/UNIFORM-MASKING-2026-09-11.md` and `docs/zk-simulation-argument.md` (v1 mask counting and its lessons), `docs/SECURITY-LEVELS.md` (every security figure), the 2026-09-23 hiding analysis in the v2 run's scratchpad (`zk-proof/THEORY.md` §4, §6, §11; `ATTACKS.md` §2, §6; `ZK-PROOF-PLAN.md` §3.5), and the papers of §18.

Notation: `H` = SHA-256. `‖` = concatenation. `p = 2^64 - 2^32 + 1`. `F_p^4 = F_p[x]/(x^4 - 7)` (revision 6; revisions 1 to 5 used `F_p^3 = F_p[x]/(x^3 - x - 1)`). Felts are 8-byte u64 little-endian, canonical (< p); F_p^4 elements are 32 bytes, `c0 ‖ c1 ‖ c2 ‖ c3`, each canonical (F_p^3 elements were 24 bytes). Decoders refuse, never reduce (audit F28): `Error::NonCanonical { offset }` names the offset of the felt, or of the 24-byte value for an F_p^3 element (`tests/decoders.rs` covers every decoded position). `w_c` = constrained columns, `k` = quotient chunks, `h_p` = chunk-randomizer length, `m` = split stride, `b` = mask rows per constrained column, `R` = the FRI mask polynomial.

## 1. Scope

- Profile R (WP4): one proof shape for C6v2 (insert: C, old_root, new_root, leaf_index) and C7v2 (spend: N, root, pool_tag, bind), per decision D6. The shape fixes every length, every count and the transcript schedule, so a proof, its upload and its verification fragments are identical in form for both circuits.
- Profile V48 (WP4b): one proof shape for the value join-split of SPEC-DELTA-V2-VALUE (circuit 8, air id 2, 40 public-input felts), §19.
- Profile V36 (WP4b): the V48 shape with 36 queries, the tested fallback of founder decision D-V19 (circuit 8, air id 3, 40 public-input felts), §19.5.
- Profile V61 (revision 6, the only profile the crate builds): the value join-split over F_p^4 with 61 queries and 20 grinding bits (circuit 8, air id 4, header shape field 4, 40 public-input felts), §2 and §19.6. R, V48 and V36 are retired; the bullets above are their record. The three shapes differ in the header's shape field, in their air ids and in their lengths, so a proof of one is never read as a proof of another (`tests/shapes.rs`). The sections below state profile R's numbers unless they name V48 or V36.
- DEEP-ALI over one batched arity-2 FRI. Every challenge is in F_p^3.
- Hiding by construction (§12). A simulator that never sees the witness outputs the whole view of the interactive proof with the identical distribution, for every witness and every challenge. The compiled proof adds a random-oracle residual of at most `q_H·N_u·2^-256 + q_H·(N_P + ν + 2)·2^-256 + q_H^2·2^-256` (§12.5). This is proven on paper here, and WP7 tests it.
- The proof has a FIXED length: **230,144 bytes** for profile V61, 61 chunks with its two output records [M: every V61 proof the tests make has that length, `tests/round_trip.rs`] (§7, §19.6). Retired profiles: **98,496 bytes** [D], 26 chunks of 3,840 bytes, for profile R; **173,664 bytes** for profile V48 at w_c = 61, 46 chunks with its two output records (§19); **133,344 bytes** for profile V36, 36 chunks with the same records (§19.5). Every proof the prover makes has that length [M] (`tests/round_trip.rs`, both circuit shapes, several witnesses; log `40-final-workspace-test.log` in `v2-run/logs/v2c-wp4-resume/`).
- Profile V61's 61 queries are verified in **16 independent fragments**, 15 of 4 and the last of 1 (§8). Retired profiles: the 36 queries in **4 independent fragments** of 9; profile V48's 48 in 8 fragments of 6, profile V36's 36 in 6 fragments of 6. The AIR identity at the out-of-domain point is checked once, in the consuming transaction (§9).

## 2. Parameters (profile V61)

Profile R's table of revisions 1 to 5 is the R column of §19.1; V48 and V36 are there too. `shape::Shape` for `ProfileV61` in `params.rs` holds these values, and the `const` asserts below its definition pin every derived number.

| Symbol | Value | Source / status |
|---|---|---|
| e (extension degree) | 4: F_p^4 = F_p[x]/(x^4 - 7) | `v2/ext4` (x^4 - 7 irreducible: 7 is a non-residue and p = 1 mod 4) |
| n (trace rows) | 2^12 = 4,096 | the VJS AIR (`v2/vjs`, `TRACE_ROWS`) |
| blowup | 32 (rate 1/32) | unchanged |
| \|D0\| (LDE) | 2^17 = 131,072, coset 7·<omega> | 32n |
| w_c (constrained columns) | 61 | the VJS AIR |
| mask columns | 4: the base coordinates of R ∈ F_p^4[X], degree < n, every row random | HK24 Protocol 2 |
| trace-tree width | 65 felts per row (61 + 4) | w_c + e |
| b (mask rows per constrained column) | at least 252 = 2(e·n_F + n_D) = 4q + 8 | HK24 eq. (10), §12.3 |
| witness rows | 3,844 = n - b, what the VJS AIR declares (`WITNESS_ROWS`) | `zk.rs`, `v2/vjs/src/layout.rs` |
| k (quotient chunks, F_p^4 coefficients, degree < n) | 8 | unchanged |
| h_p (F_p^4 coefficients per chunk randomizer) | 123 = n_F + n_D = 2q + 1 | HK24 eq. (9) |
| m (split stride) | 3,973 = n - h_p | §6.2 |
| composition degree | < 31,907 = (k - 1)·m + n | §6.2; the VJS AIR's composition has degree at most 28,790 (3,968 + 7 × 4,095 over Z_T of degree 3,843, `v2/vjs/src/constraints.rs` header, `v2/vjs/tests/theorem_h.rs`); `prove` refuses one that does not fit, and every V61 round trip proves |
| C (composition coefficients drawn) | 256 | the VJS AIR |
| DEEP coefficients drawn | 70 = 61 gamma + 8 delta + beta_0 | option B of Q12 |
| L (functions batched into layer 0) | 70 = 61 + 8 + R | §13 |
| OOD values | 130 = 61 T_c(z) + 61 T_c(z·g) + 8 ĉ_j(z) | 2w_c + k |
| q (queries, drawn with replacement) | 61 | the smallest q whose quantum line reaches 256/3 at g = 20 (§13; `tools/security-levels/tests/v2_format.rs`) |
| g (grinding bits) | 20 | `GRINDING_BITS_V2` |
| Merkle cap height | 5 (32 nodes, 1,024 bytes per commitment) | unchanged |
| leaf salt | 32 bytes in every trace and quotient leaf; none in FRI leaves | unchanged |
| FRI | arity 2, 5 folds, 4 committed layers, final polynomial of 128 coefficients on a final domain of 4,096 points; degree bound on layer 0 = n | unchanged rule (n/32 on \|D0\|/32) |
| fragments | 16: fragments 0 to 14 hold 4 queries, fragment 15 holds 1 | §8, set by measured CU (§11) |
| public inputs | 40 felts | the VJS AIR |
| circuit id, air id, header shape field | 8, 4, 4 | a V48 proof (air id 2, shape 2) is refused as a V61 proof |
| output records in the buffer | 2 × 1,344 bytes | unchanged |

`layout.rs`, `envelope.rs` and `zk.rs` pin the numbers derived from these with `const` asserts. Every committed polynomial (constrained columns, mask columns, randomized chunks) has degree < n. So FRI enforces n on layer 0, and the rate, rho+ and the LDE size are those of revision 1 (`params.rs` asserts `FRI_DEGREE_BOUND == TRACE_LEN`).

## 3. Domains and encodings

- **LDE domain.** D0 = h·<omega>, h = 7 (the multiplicative generator of F_p^*), omega = 7^((p-1)/2^15). Position `p` is the point `x_p = h·omega^p` (natural order). Since omega^(2^14) = -1, position `p + 2^14` is `-x_p`.
- **Trace domain.** H = <g>, g = omega^32, |H| = 1,024. The coset D0 misses H and every other subgroup.
- **Pair index.** A drawn position `p` in [0, 2^15) is used as the pair index `j = p mod 2^14`. The pair (x_j, -x_j) is one leaf of every layer-0 tree and the input of fold 0. Drawing p uniform in [0, 2^15) and drawing j uniform in [0, 2^14) give the same distribution over pairs.
- **FRI layer i** (i = 0..5) lives on h^(2^i)·<omega^(2^i)>, of size 2^15 / 2^i. The point of position `p` in layer i+1 is the square of the point of position `p` (and of `p + size/2`) in layer i. Layer 0 is D̂ = D + R (never committed). Layers 1 to 4 are committed. Layer 5 is the final domain (1,024 points), where the prover sends a polynomial of degree < 32 in coefficient form, ascending.
- **Trace-tree rows** are base-field values: 34 felts, 272 bytes: the 31 constrained values, then R_0, R_1, R_2, the coordinates of R at that point (R = R_0 + R_1·x + R_2·x^2 in the basis of `p01-ext3`). **Chunk values, OOD values, layer-0 values, FRI values and final coefficients** are F_p^3 elements, 24 bytes each.

## 4. Commitments

- **Salted leaf** (trace tree, quotient tree) = H(0x00 ‖ tree_id ‖ salt ‖ lo ‖ hi), with a 32-byte `salt` per leaf that travels next to the opened values (§7). `lo` and `hi` are the wire encodings of the values at pair positions j and j + 2^14.
- **Unsalted leaf** (FRI layers 1 to 4) = H(0x00 ‖ tree_id ‖ lo ‖ hi). The FRI trees need no salt: in the simulation they are built from a layer-0 function that has the honest conditional law (HK24 Lemma 2, §12.5).
- **tree_id:** 0 = trace, 1 = quotient, 1 + i = committed FRI layer i (2..5). The byte keeps a leaf of one tree from being presented as a leaf of another, and separates the salted from the unsalted format.
- **Node** = H(0x01 ‖ left ‖ right). These are v1's tags (`stark/src/compact.rs:39-62`).
- **Cap.** Every committed tree stops 5 levels below its root. The commitment is the 32 nodes of that level in index order, 1,024 bytes, absorbed as-is by the transcript (`commitment_bytes = 1,024`). A path is the list of siblings from the leaf level up to the cap level, starting at the leaf level. It ends on cap node `j >> path_len`.
- **Salts (prover side).** salt(tree, j) = H("P01/v2/leaf-salt" ‖ seed ‖ u8(tree_id) ‖ u32le(j)), with a 32-byte seed drawn from the CSPRNG for each proof, never published, never logged, never reused (`merkle::leaf_salt`). Drawing each salt directly from the CSPRNG is equivalent. The verifier never derives a salt: it hashes the 32 bytes the proof carries, and a salt is not a field element, so it gets no canonicity check. Salts are not absorbed separately by the transcript; the caps bind them.

| Tree | Leaves | Depth | Siblings per path | Leaf bytes hashed |
|---|---|---|---|---|
| trace | 2^14 pairs of 34-felt rows | 14 | 9 | 2 + 32 + 544 = 578 |
| quotient | 2^14 pairs of 8 F_p^3 values | 14 | 9 | 2 + 32 + 384 = 418 |
| FRI layer 1 / 2 / 3 / 4 | 8,192 / 4,096 / 2,048 / 1,024 pairs | 13 / 12 / 11 / 10 | 8 / 7 / 6 / 5 | 2 + 48 = 50 |

**Known answers.** `tests/merkle_known_answers.rs` takes nothing from `merkle.rs`: it rebuilds every salt, leaf, node and cap of a real proof's six trees from raw SHA-256 (held to the published known answers of FIPS 180-2 Appendix B and of the empty message) over the byte strings of this section, with the offsets of §7 written as numbers, and compares them with the proof's caps, opened salts and opened paths. It pins the salt derivation as this crate's prover implements it; the verifier never derives a salt. WP6's hashing must reproduce these answers.

**Why SHA-256 and not Poseidon2 for these trees.** SHA-256 is the `sol_sha256` syscall. WP0f measured 161 CU for a node hash and 168.4 CU per path level [M]. One Poseidon2 permutation is 736 u64 multiplies (WP2) [M]. At the measured 76.9 CU per multiply, that is about 57k CU per permutation [D], before any overhead. Six Poseidon2 paths per query would not fit a transaction. Poseidon2 is the note-tree hash: the circuit uses it for the depth-22 path, and the public inputs carry its digests (`statement.rs`). It is never computed on chain.

## 5. Transcript order

The transcript is `p01_transcript_v2::StarkTranscript` seeded with the salted statement digest (transcript SPEC §1: version 2, air_id 1, circuit_id 6 or 7, deployment = the consuming program id, submitter = the key that signs the consuming transaction, the header's statement salt, and 16 public-input felts). Its parameters:

| Params field | Value |
|---|---|
| commitment_bytes | 1,024 |
| num_composition_coeffs | 64 |
| num_ood_evals | 70 = 31 (T_c(z)) + 31 (T_c(z·g)) + 8 (ĉ_j(z)) |
| num_deep_coeffs | 40 = 31 (gamma_c) + 8 (delta_j) + 1 (beta_0): option B of Q12 (§6.3). Option A would have drawn 71 |
| num_fri_layers | 4 |
| fri_final_poly_len | 32 |
| grinding_bits | 16 |
| num_queries | 36 |
| lde_domain_size | 32,768 |

Order, as the transcript enforces it:

1. TRACE_COMMIT: trace cap. **R is committed here**, inside the trace tree, before every challenge and so before the batching challenge (step 6), as HK24 Protocol 2 requires.
2. COMPOSITION_COEFFS: alpha_0..63.
3. QUOTIENT_COMMIT: quotient cap. The chunk randomizers t_i are committed here, inside the chunks.
4. OOD_POINT: z, in F_p^3 \ F_p.
5. OOD_EVALS: the 70 values, in the order above. R has no OOD value.
6. DEEP_COEFFS: gamma_0..30, delta_0..7, beta_0. R's coefficient is 1 and is not drawn.
7. For i = 1..4: FRI_LAYER_COMMIT (round i-1) with the cap of layer i, then FRI_FOLD (round i-1), which gives beta_i.
8. FRI_FINAL_POLY: 32 coefficients.
9. GRINDING: the nonce.
10. QUERY_POSITIONS: 36 positions in [0, 32,768), in order.

The hiding construction needs no new transcript step: the WP3 crate is unchanged, and only the counts above move. `tests/transcript_order.rs` replays this list step by step with the low-level `Transcript` (explicit step tags and rounds) and requires every challenge and the final state of `verify::replay_transcript`; it also checks that a change to one header field moves the challenges drawn after it and none drawn before it.

**beta_0 comes out of the DEEP draw.** Fold 0 folds D̂, which is fixed once the two caps, the OOD values and the DEEP coefficients are fixed. No prover message sits between the DEEP coefficients and fold 0, so drawing beta_0 as one more independent element of the same challenge is equivalent to drawing it in a step of its own. v1 derives its fold-0 challenge from the same transcript state as its DEEP coefficient. The transcript API has no step for a fold without a commitment, and this lane does not own that crate. Question Q6 in §15 asks whether to add one.

The final transcript state, after QUERY_POSITIONS, binds the digest and every header byte. A fragment receipt stores it (§8, §10).

## 6. The protocol

### 6.1 The committed trace

- **Constrained columns** (31) [WP5]. Each has a set B_c of at least b = 150 rows filled from the CSPRNG. In this crate B_c is the last n - `AirProver::WITNESS_ROWS` rows of every column, and `prove` fills them itself (§6.4 step 2). No transition or boundary constraint reads those rows, so the AIR holds whatever their values are. As a polynomial the column is then W_c + Z_{W_c}·s_c: W_c interpolates the witness rows with zeros on the mask rows, Z_{W_c} vanishes on the witness rows, and s_c is uniform on F_p[X] of degree < b. This is the row mask of v1, and it is HK24's randomizer v_H·r with Z_W in place of v_H (THEORY Lemma 1). It keeps the degree < n, where v_H·r would raise it to n + h. The constraints read rows at offsets 0 and 1 only.
- **Mask columns** (3). R_0, R_1, R_2 are drawn from the CSPRNG on all n rows (`prover::draw_mask_columns`). R = R_0 + R_1·x + R_2·x^2 is then uniform on F_p^3[X] of degree < n = the FRI degree bound. No constraint reads them. They have no OOD value and no DEEP term, and they are opened only at ±x_j.

### 6.2 The randomized split of the quotient

The AIR gives the composition polynomial q (degree < 7,681 [WP5]) in coefficient form over F_p^3. Its blocks are q_0 .. q_6 of m = 951 coefficients each, and the top block q_7 takes the rest (< n coefficients): q = sum_{i<8} X^(i·m) q_i. The prover draws t_1 .. t_7, independent and uniform on F_p^3[X] of degree < h_p = 73 (`prover::draw_chunk_randomizers`), and commits the chunks

```
ĉ_0 = q_0 + X^m·t_1
ĉ_i = q_i - t_i + X^m·t_(i+1)      (1 <= i <= 6)
ĉ_7 = q_7 - t_7
```

This is HK24 eq. (8) (from PLONK, GWC19) with the stride m in place of the paper's chunk size k̂ = |H| + (d+1)h/d. The t terms telescope: sum_i X^(i·m) ĉ_i = q exactly, and every ĉ_i has degree < m + h_p = n (`prover::randomized_split`, tested in `tests/skeleton.rs`). HK24 keeps k̂ and raises every chunk to degree k̂ + h_p. It then proves the non-power-of-two degree bound by splitting the batched function into h_0 + X^(h-1)·h_1, at the cost of one more FRI commitment (HK24 Protocol 2 step 2, §5). The stride keeps every chunk below n instead, so FRI and its rate do not change. The price is a lower composition bound: 7,681 instead of 8n = 8,192.

### 6.3 The layer-0 function (never committed; the verifier evaluates it at x_j and -x_j)

Option B of Q12, decided 2026-09-23 and implemented in `deep.rs` (one two-point quotient per column, U_c the line through (z, T_c(z)) and (z·g, T_c(z·g))):

```
D(x) = sum_c gamma_c (T_c(x) - U_c(x)) / ((x - z)(x - z·g))
     + sum_j delta_j (ĉ_j(x) - ĉ_j(z)) / (x - z)
D̂(x) = D(x) + R(x)
```

The verifier and the prover share one fraction (`deep::deep_fraction`): with a_z = sum gamma_c T_c(z), b_zg = sum gamma_c T_c(z·g), c_z = sum delta_j ĉ_j(z) and slope = (b_zg - a_z)/(z·g - z), all fixed per proof, D(x) = num/den with num = (sum gamma_c T_c(x) - a_z - (x - z)·slope) + (sum delta_j ĉ_j(x) - c_z)·(x - z·g) and den = (x - z)(x - z·g). `tests/skeleton.rs` checks it against the definition above, written separately (the line U_c in Lagrange form, one division per term).

Option A (not taken; recorded for Q12):

```
D(x) = sum_c gamma_c  (T_c(x) - T_c(z))   / (x - z)
     + sum_c gamma'_c (T_c(x) - T_c(z·g)) / (x - z·g)
     + sum_j delta_j  (ĉ_j(x) - ĉ_j(z))   / (x - z)
D̂(x) = D(x) + R(x)
```

c runs over the 31 constrained columns only and j over the 8 chunks. Every drawn coefficient is an independent F_p^3 element (audit F02). R enters with coefficient 1 (HK24 eq. (2)), and R(x) is read from the last three felts of the trace-tree row. The verifier checks the AIR only at z (phase 2, §9). So a query opens rows at x and -x and never at g·x: no next-row value travels. D has degree < n - 1 under either option, and R is uniform on the whole bound n, so D̂ is uniform on the polynomials that match the opened values, whatever D is. That is the decoupling of §12.4.

**FRI fold** (arity 2, `fri.rs`): with y the point of the low slot, `f'(y^2) = (f(y) + f(-y))/2 + beta·(f(y) - f(-y))/(2y)`. The verifier never inverts a field element for this: `1/x_j = h^-1·omega^(2^15 - j)` (~30 multiplies), and `1/y` for each later layer is the square of the previous one, with a sign flip when the value sits in the high slot.

### 6.4 Prover steps (`prover.rs`)

1. digest = statement digest (public inputs, deployment, submitter, a fresh 32-byte statement salt that `prove` draws from its `Csprng`).
2. Randomness from the CSPRNG, all of it drawn inside `prove`, in this order: the statement salt (32 bytes); the constrained columns' mask rows, rows `AirProver::WITNESS_ROWS`..n of each column, column by column, rows ascending (31 × 150 felts for an AIR with 874 witness rows); R's 3 columns on all n rows; t_1..t_7 (73 coefficients of 3 felts each); the leaf-salt seed (32 bytes). That is 9,255 felts and 64 bytes per proof for such an AIR [D]. The caller's `Trace` holds the witness rows only, so a caller cannot supply a mask row, and `prove` refuses an AIR that leaves fewer than 150 of them (`Error::Air`). `tests/randomness.rs` replays a deterministic source in this order and recomputes every commitment from it.
3. The 34 trace-tree columns to coefficients (inverse NTT on H), then LDE on D0 (coset NTT, WP0d's code path).
4. Trace tree over salted pair leaves; commit the cap.
5. Draw alpha (64).
6. q from the AIR: `AirProver::composition_on_lde` gives q on D0; the prover interpolates it (3 coset inverse NTTs) and refuses with `Error::Air` when a coefficient at index 7,681 or above is non-zero, which is what a witness that breaks a constraint produces (`tests/round_trip.rs`, which also checks the bound itself: a composition of degree exactly 7,681 is refused, one of degree 7,680 proves and verifies). `randomized_split` gives 8 chunks of degree < n. LDE each chunk on D0 (3 base NTTs per chunk).
7. Quotient tree over salted pair leaves of 8 extension values; commit the cap.
8. Draw z; evaluate T_c(z), T_c(z·g) (constrained columns only) and ĉ_j(z) from the COMMITTED polynomials (v1's B1 rule); absorb the 70 values.
9. Draw the DEEP coefficients (40, option B).
10. D̂ = D + R on D0, with batch inversion of (x - z) and (x - z·g) over the domain.
11. Fold with beta_0 into layer 1. For i = 1..4: tree and cap of layer i (unsalted leaves), draw beta_i, fold.
12. Layer 5 (1,024 points) to coefficients. Refuse (`Error::ProverInvariant`) if a coefficient at index 32 or above is non-zero (the prover-side twin of the degree bound, as v1's B1 assert; `tests/round_trip.rs` puts such a coefficient there through a test-only fault and expects the refusal). Absorb the 32 coefficients.
13. Grind 16 bits; draw the 36 positions.
14. Serialise (§7), each layer-0 leaf with its salt.
15. Drop the seed, the mask draws and the randomizers. None of them may be reused by another proof.

Measured [M] on the test AIR of this shape (`examples/prove_timing.rs`, 15 proofs, native release build, Windows x86_64, one thread, on a machine shared with other work): on 2026-09-26, with `prove` drawing the mask rows itself, proving median 144.57 ms (min 141.23, max 149.73), one fragment's verification median 0.062 ms, phase 2 median 0.021 ms (log `55-prove-timing.log` in `v2-run/logs/v2c-wp4-resume/`); on 2026-09-23, before the repair, 142.75 ms (min 138.42, max 149.69), 0.062 ms and 0.021 ms (log `44-prove-timing.log` in `v2-run/logs/v2c-wp4/`). The two medians differ by less than the spread of either run. The real AIRs (WP5) have their own composition cost, and wasm32 was not timed.

## 7. Wire format, byte by byte

`Proof = HEADER ‖ Q_0 ‖ Q_1 ‖ … ‖ Q_60`, where `Q_i` is query i in draw order. Length **230,144 bytes** for profile V61, always [M: `tests/round_trip.rs`, `tests/wire.rs`]. `ProofView::new` refuses any other length, and a wrong magic, version or shape. The offsets are pinned in `layout.rs`.

**Header** (14,448 bytes):

| Offset | Bytes | Field |
|---|---|---|
| 0 | 4 | magic `P1V2` |
| 4 | 2 | version, u16 LE = 2 |
| 6 | 2 | shape, u16 LE = 4 (profile V61). Not a circuit id: nothing on the wire names the circuit |
| 8 | 32 | statement salt (the statement digest's salt; not a leaf salt) |
| 40 | 1,024 | trace cap (61 constrained + 4 mask columns) |
| 1,064 | 1,024 | quotient cap |
| 2,088 | 4,160 | 130 OOD values: T_0..60(z), T_0..60(z·g), ĉ_0..7(z), 32 bytes each |
| 6,248 | 1,024 | cap of FRI layer 1 |
| 7,272 | 1,024 | cap of FRI layer 2 |
| 8,296 | 1,024 | cap of FRI layer 3 |
| 9,320 | 1,024 | cap of FRI layer 4 |
| 10,344 | 4,096 | final polynomial, 128 coefficients, ascending |
| 14,440 | 8 | grinding nonce, u64 LE |

**One query** (3,536 bytes). The offsets are relative to the start of the query, and query i starts at 14,448 + 3,536·i. `j` is the pair index of §3 (j < 2^16; the pair is (x_j, x_(j + 2^16)) = (x_j, -x_j)).

| Offset | Bytes | Field |
|---|---|---|
| 0 | 520 | trace-tree row at position j (point x_j): 61 constrained felts, then R_0, R_1, R_2, R_3 |
| 520 | 520 | trace-tree row at position j + 2^16 (point -x_j) |
| 1,040 | 32 | trace leaf salt |
| 1,072 | 352 | trace path, 11 siblings |
| 1,424 | 256 | ĉ_0..7 at x_j |
| 1,680 | 256 | ĉ_0..7 at -x_j |
| 1,936 | 32 | quotient leaf salt |
| 1,968 | 352 | quotient path, 11 siblings |
| 2,320 | 32 | layer 1: sibling value |
| 2,352 | 320 | layer 1: path, 10 siblings |
| 2,672 | 32 | layer 2: sibling |
| 2,704 | 288 | layer 2: path, 9 |
| 2,992 | 32 | layer 3: sibling |
| 3,024 | 256 | layer 3: path, 8 |
| 3,280 | 32 | layer 4: sibling |
| 3,312 | 224 | layer 4: path, 7 |

Bytes hashed per leaf [D, §4's format]: trace 2 + 32 + 2 × 520 = 1,074, quotient 2 + 32 + 2 × 256 = 546, FRI 2 + 2 × 32 = 66. `tests/merkle_known_answers.rs` rebuilds every tree of a V61 proof from raw SHA-256 with these numbers.

Profile R's tables of revisions 1 to 5 (header 8,640 bytes, query 2,496 bytes, proof 98,496 bytes) are in the history of this file; the two paragraphs below are profile R's and stay as its record.

**Sibling only.** For a committed layer the verifier has already computed one slot of the pair (the fold of the layer below). The proof carries the other slot. The leaf is rebuilt with the computed value in its slot (low if the position is below half, high otherwise), so a wrong computed value fails the Merkle check exactly as a wrong opened value would.

**Nothing is variable.** No length prefixes, no query count, no position, no deduplication of shared paths. A duplicated position is opened twice (probability about 1 - prod_{i<61}(1 - i/2^16) ≈ 0.027 for 61 draws over 2^16 pairs at V61 [D]; ~0.04 for 36 draws over 2^14 pairs at R).

**What changed from revision 1** (97,584 bytes) [D]: the header loses 240 bytes (80 → 70 OOD values: no lift or randomizer column has one). Each query gains 32: the two rows lose 32 bytes (36 → 34 felts), and the two salts add 64. Net +912 bytes, still 26 chunks. DESIGN-V2 estimated about 158 KB with four trace rows and two trace paths per query, both values of every FRI pair, and full paths. This format drops all three, and caps save 5 levels on each of the 6 paths of a query.

**Size against the alternatives** [D] (`layout.rs` pins the chosen row):

| Committed layers / final coefficients | Header | Per query | Proof | 3,840-byte chunks |
|---|---|---|---|---|
| 9 / 1 (DESIGN-V2's fold count, with this format) | 13,016 | 2,936 | 118,712 | 31 |
| 6 / 8 | 10,112 | 2,768 | 109,760 | 29 |
| 5 / 16 | 9,280 | 2,648 | 104,608 | 28 |
| **4 / 32 (chosen)** | **8,640** | **2,496** | **98,496** | **26** |
| 3 / 64 | 8,384 | 2,312 | 91,616 | 24 |

**Variants of the chosen row** [D]: 16-byte salts give 2,464 per query and 97,344 bytes (26 chunks; Q13). k = 9 gives a header of 8,664, 2,544 per query and 100,248 bytes, **27 chunks** (Q15). w_c = 30 gives 97,872 bytes, and w_c = 32 or 33 gives 99,120 or 99,744 bytes, all 26 chunks. w_c = 34 needs 27 chunks.

## 8. Fragments

- Profile V61: fragment f (0..15) owns queries 4f .. min(4f + 3, 60), the byte range `[14,448 + 14,144·f, 14,448 + 14,144·(f + 1))`, clamped to the proof for fragment 15, which owns query 60 alone. Four queries is the most a fragment can verify under the margin rule of §11: 941,863 CU measured for the worst fragment of a leased payment, against a cap of 958,801 (§11). Profile R: fragment f (0..3) owned queries 9f .. 9f + 8. For any shape, fragment f owns queries f·QPF .. min((f + 1)·QPF, q) with QPF = ceil(q / fragments), and no fragment is empty (`shape::fragment_queries`): profile V48 has 8 fragments of 6, profile V36 6 of 6.
- **Input:** the statement digest (32 bytes, salted, so it reveals neither the circuit nor the public inputs) and the whole proof (read-only).
- **Work:**
  1. Replay the whole transcript from the header (§5), including the proof of work.
  2. Precompute `sum gamma_c T_c(z)`, `sum gamma_c T_c(z·g)`, their slope over (z·g - z) and `sum delta_j ĉ_j(z)` (`deep::DeepPrecomp`).
  3. For each of its queries (4 at V61, 9 at R): the two salted layer-0 openings to their caps, D̂ at x_j and -x_j, fold 0, then for layers 1..4 the Merkle check of the rebuilt leaf and the fold, and finally the final polynomial at the layer-5 point equal to the folded value.
- **Output:** a receipt holding the fragment index and the transcript's final state.
- **Independence.** No fragment reads another's output, and none writes the buffer. They can run in any order, in parallel, in the same slot.
- **Completeness.** The fragment receipts (16 at V61, 4 at R) with the same final state, plus phase 2, check everything a monolithic verifier checks. Every query is checked by exactly one fragment. The header is replayed by all of them and by phase 2.

## 9. Phase 2 (Finalize, in the consuming transaction)

In code: `verify::finalize` (steps 1-3; it returns (circuit_id, digest)) and `verify::verify_phase2` (step 3 alone). `verify::verify_proof` runs the 4 fragments and `finalize` in one call, for tests and off-chain checks.

1. Read the header from the buffer. Recompute the digest from the real public inputs (16 felts, padding must be zero), the real signer (`submitter`), the consuming program id (`deployment`, known to the verifier through the consumer PDA signer) and the header's statement salt.
2. Replay the transcript. All four receipts must be present and must hold this replay's final state. A receipt made under any other digest or header cannot match.
3. AIR identity: `sum_{i<8} z^(i·951) ĉ_i(z) == A::quotient_at_z(z, T(z), T(z·g), alpha, pi)` (`verify::recombine_quotient`, `air.rs`). The t_i cancel in the left-hand side, which is q(z). WP5 implements the right-hand side for C6v2 and C7v2, boundary terms included, as v1's [C2] fold. R does not enter phase 2.
4. Close the buffer and the four receipts, with all rent to the buffer authority. Return (circuit_id, digest) to the caller. For a leased protocol-owned buffer (§10.1), the pool transaction releases the lease instead: the buffer stays, the bond and the receipts' rent go back to the lessee.

On chain at profile V61, since founder decision D12, the verifier program checks the receipts of step 2 in a separate aggregation transaction and its finalize reads one aggregate receipt in their place (§19.7).

## 10. On-chain envelope and speed design

Goal (founder): the fastest shield and withdrawal that break nothing. The critical path after the proof exists is **three slot-stages**: upload, fragments, pool transaction. The hiding construction leaves this shape unchanged: the proof is 912 bytes longer and still 26 chunks, and the fragments get cheaper (§11).

| Step | Transactions | When | Why it is fast |
|---|---|---|---|
| A. Create buffer + init + create 4 receipt PDAs (the per-flow buffer; a leased buffer replaces this row, §10.1) | 1 (legacy size: 2 signatures, ~8 accounts) | **while the prover runs** | The buffer size is fixed (98,560 bytes), so it can exist before the proof does. It uses a fresh random address, so it is never reused across proofs. It is not unlinkable: the buffer authority signs its creation and all 26 WriteChunk transactions (`envelope.rs`, `BUF_AUTHORITY`, `ix::WriteChunk`) and receives the rent when the pool transaction closes it, so on chain the buffer is tied to that key and to the consuming transaction (on-chain linkage is outside the scope of §12.5). Init sits in the same transaction as the creation, so nobody can claim an empty buffer in between |
| B. WriteChunk × 26 | 26 transaction-v1 envelopes (3,840 bytes of proof each; the last one 2,496) | all at once | **Order-free:** chunk c always lands at byte 3,840·c, and a bitmap records it. Writes to one account are serialised inside a block but can all land in the same slot; 26 × a ~30k CU limit is far below the per-account block limit (12M CU when last checked). Retries are idempotent |
| C. VerifyFragment × 4 | 4 legacy transactions | the slot after B | The buffer is **read-only** for them, and each writes only its own receipt, so they share no write lock and can execute in parallel. With distinct fee payers they also run on different threads. They are permissionless: a copy of the transaction writes the same receipt |
| D. Pool transaction: Finalize by CPI + insert or spend + close buffer and receipts | 1 (buffer + 4 receipts + authority + submitter + consumer PDA + the pool's own accounts: ~20 accounts, ~1,000 bytes [E], so it should fit a legacy transaction a browser wallet can sign; WP6/WP8 measure it) | the slot after C | One transaction verifies, consumes and pays back all transient rent: ~0.693 SOL [D] = buffer (128 + 98,560 bytes) × 6,960 lamports ≈ 0.687 SOL, plus 4 receipts × (128 + 80) × 6,960 ≈ 0.0058 SOL (DESIGN-V2's figure for its 158 KB proof was ~1.10 SOL) |

**Uniform shape (D6).** For both circuits: the same A, the same 26 chunks of the same sizes, the same 4 fragments with the same instruction data (digest + index), and the same Finalize accounts and data length (16 public-input felts). What remains is the pool instruction itself (insert or spend), which DESIGN-V2 lists as the inherent residual.

**CU padding.** Phase 1 depends on public bytes only and is identical in form for both circuits, so padding it hides nothing. Phase 2 runs in the pool transaction, which already names the operation. This spec therefore pads nothing. Question Q5 in §15 asks the founder to confirm that.

**Why not a chunk account per chunk.** Separate chunk accounts would remove even the in-block serialisation of B. The price is that D must close 26 more accounts: about 45 accounts, a transaction-v1 envelope, and no browser wallet. B lands in one slot either way, so the single buffer is kept.

**Latency** [E] (to be measured in Phase 6 against the 18.6 / 20.8 / 23.0 s gate):

- **Proof:** DESIGN-V2 estimated 1 to 2 s with the WP0d NTT. The hiding construction adds little work. The prover draws about 9,300 felts, derives 32,768 leaf salts (one SHA-256 block each: a few ms native, tens of ms in wasm32 [E]) and splits q, which only moves coefficients. It LDEs 34 base columns instead of DESIGN-V2's 36. The extension-field DEEP and FRI work roughly triples the post-commitment arithmetic, but the LDE NTTs of 34 + 24 columns at 2^15 points dominate. Measure native and wasm32.
- **After the proof:** three stages of about one slot each (~0.4 s), plus the RPC round trips and the confirmation level the client waits for. That is about 1.2 to 2.5 s if each stage is sent as soon as the previous one is seen at `processed`.
- **Account creation (A):** off the critical path.
- **Q1 and speed:** by the estimates of §11, a 12-query fragment is under the 1.4M cap in three of the four cases: ~1.22M under option B (87%), ~1.15M under option A with batch inversion (~82%), ~0.97M under option B with batch inversion (~69%); only option A without batch inversion (~1.41M) is over. The rule is a margin rule: WP0f found the previous model off by up to +46%, so only B with batch inversion keeps a margin comparable to 4 × 9's. Three fragments would save one transaction in the same slot and no latency. 4 × 9 stays the default until WP6 measures.

### 10.1 Leased protocol-owned buffers (founder decision D-V10; WP4b)

This is the one change of the committed envelope (SPEC-DELTA-V2-VALUE §1.1, §6.9). The per-flow buffer of row A stays as it is, byte for byte: its layout, its receipt seeds [RECEIPT_SEED, buffer, [f]], its writes by its authority, and its close by the pool transaction with all rent to the authority. A protocol-owned buffer (bit 1 of the flags byte at `BUF_FLAGS`, the buffer pool's authority at `BUF_AUTHORITY`) is reused across flows under leases. `lease.rs` states the four rules as pure checks with no Solana dependency; WP6's verifier program and WP8's pool must reproduce them:

1. **Lessee-only writes.** `lease(buffer)` requires a free protocol-owned buffer. It records the lessee (the key that will sign the pool transaction), a fresh nonce (the previous one plus one), the bond and the expiry slot (at most 150 slots after the lease [E]), and it empties the chunk bitmap, so every flow rewrites the whole payload and the pool transaction requires every chunk written in this lease. WriteChunk to a leased buffer is accepted only when signed by the live lessee, up to the expiry slot. A live lease cannot be taken over: `lease` refuses while the record says leased, including after the expiry slot until `expire_lease` frees it.
2. **Receipts per lease.** A leased buffer's fragment receipts are PDAs [LEASED_RECEIPT_SEED, buffer, u64le(nonce), [f]]. VerifyFragment writes the live lease's receipt (rent from the lessee) and is refused after the expiry slot. The pool transaction takes receipt f at that address only, so a receipt left by an earlier lease neither satisfies the current lease nor blocks the creation of its receipts. The two seed prefixes (`p01v2-rcpt`, `p01v2-lrcpt`) differ in length, so no per-flow seed list concatenates to a leased one.
3. **A bond and a maximum duration.** `lease` takes a bond of exactly 0.01 SOL [E]. The consuming pool transaction refunds the bond and the receipts' rent to the lessee. `expire_lease`, permissionless, is refused up to and at the expiry slot; afterwards it frees the buffer and forfeits the bond and the stale receipts' rent to the fee pot, whose surplus counter records them (SPEC-DELTA-V2-VALUE §6.12). A pool transaction or a fragment receipt after the expiry slot is refused.
4. **The per-flow buffer is always accepted.** The pool transaction's buffer check takes a per-flow buffer on the committed rules alone (its committed receipts). It reads no lease record, so no state of the leased pool can refuse it. A protocol-owned buffer is never taken as a per-flow one: the flag decides which rules apply.

**Layouts.** The lease record is the PDA [LEASE_SEED = `p01v2-lease`, buffer], 104 bytes: discriminator `P1V2LSE\0` (0), buffer (8), lessee (40), nonce u64 LE (72), bond u64 LE (80), expiry slot u64 LE (88), state (96: 0 free, 1 leased), bump (97), 6 reserved zero bytes. A leased receipt has the committed receipt layout (80 bytes) under the discriminator `P1V2LRC\0`, so the 8 receipts of a V48 lease cost what SPEC-DELTA-V2-VALUE §6.9 counts, 8 × (128 + 80) × 6,960 = 11,581,440 lamports, refunded (6 receipts of a V36 lease: 8,686,080 lamports) [D, the rent model of row D; `v2-run/logs/v2c-wp4b/16-derived-v36.log`]. Each protocol-owned buffer adds its lease record, (128 + 104) × 6,960 = 1,614,720 lamports of rent the protocol holds [D]. The buffer header keeps its committed layout; only the flags byte distinguishes the two kinds.

**Unchanged.** The buffer size of each shape (the header, the proof, the records), the absence of any circuit identifier and of any log that names the buffer, the fragment instruction data, and phase 2 by CPI in the pool transaction: `verify::finalize` checks what it checked, and the lease checks are separate calls around it.

**Left to WP6 and WP8.** The real address derivation (the model keys an account by SHA-256 over its seeds and the program id; the program derives the address from the same seeds), the account creation of the buffer pool (the CPI account-creation size limit, SPEC-DELTA-V2-VALUE §14), the lamport moves themselves, and the bond and the maximum duration against measured upload times (both [E], SPEC-DELTA-V2-VALUE §14). The assignment rule of SPEC-DELTA-V2-VALUE §6.9 (the relayer leases a free buffer without regard to the user) is the relayer's.

**Tests.** `tests/lease.rs`: each rule has a negative test with a positive control, on every shape where the chunk and fragment counts matter, and a mutant that removes or weakens it (§20).

## 11. Compute units

### 11.1 Profile V61, measured (revision 6)

Every figure is [M], measured in litesvm on the SBF builds of this tree (cargo-build-sbf 3.1.9, the solana-release 3.1.9 toolchain), on 2026-11-04, logs in `D:/Protocol-01-runs/frontier-2026-11-03/logs/ext4/`.

**Primitives** (`programs/p01_stark_verifier_v2/tests/ext4_mul_cu.rs` on the probe program `tests/ext4_probe`, slope over 8 to 128 repetitions, log `25-ext4_mul_cu.log`): Felt multiply 87.50; F_p^4 add 61.12; F_p^4 multiply 1,059.81 (Karatsuba over F_p^2, the form the verifier uses), against 1,495.12 with a wide accumulation and 1,489.62 schoolbook; F_p^4 square 952.72 (through F_p^2), against 1,089.22; F_p^4 × F_p 340.27; the SBF multiply with a base-field operand 346.27, with general operands 1,064.81; Frobenius 94.00; inverse (through the norm to F_p) 7,932.88. An F_p^3 multiply in the same build: 585.22.

**What bought the margin** (lane ext4; each is a cheaper evaluation of the same value, and a test holds it to the form it replaces): the Karatsuba multiply and the F_p^2 squaring (`v2/ext4`); on SBF only, the 4-multiply path when an operand is in the base field; the base-field inverse by an addition chain of 64 squarings and 9 multiplies, in place of exponentiation by p - 2 (`v2/ext3`); the domain points x_j and 1/x_j from compile-time tables of the squares of omega (`domain.rs`, `tests/domain_tables.rs` over all 131,072 positions); in phase 2, 1/Z_T by pairs of factors with the pair coefficients stepped geometrically, the powers of g from a 12-entry table, each part's own event denominators only, and the row indicators with their numerator folded into the batch inversion (`v2/vjs/src/air.rs`, `v2/vjs/tests/phase2_context.rs`). No constraint and no check changed. The first V61 build took 1,125,483 CU for the work of a 4-query fragment without the batch inversion (log `18-measure-cu_v2.txt`), 966,005 after these changes; with the batch inversion, the worst leased fragment went from 966,498 CU with the Karatsuba multiply alone (log `21-measure-cu_v2.txt`, over the cap) to 942,675.

**Per transaction**, the worst over the four flows the suite runs (payment, merge, envelope creation, envelope draw), totals of the transaction with its compute-budget instruction (`tests/cu_v2.rs`, log `26-measure-cu_v2.txt`). The margin rule is WP6's: at most 1,399,850 / 1.46 = 958,801 CU, with 1,000 CU of spread between proofs; lane ext4 applies the same rule to the phase-2 parts.

| Transaction | Worst CU | Worst flow | Room under 958,801 |
|---|---|---|---|
| verify_fragment, 4 queries (fragments 0 to 14) | 942,675 | merge | 16,126 |
| verify_phase2_part 0: periodic columns, resets, 1/Z_T, transitions | 942,137 | merge | 16,664 |
| verify_phase2_part 1: event rows 0 to 15 | 736,282 | envelope creation | 222,519 |
| verify_phase2_part 2: event rows 16 to 31 | 767,877 | envelope creation | 190,924 |
| verify_phase2_part 3: event rows 32 to 47 | 619,262 | envelope creation | 339,539 |

For comparison, profile V48 measured live on devnet over 14 flows (2026-10-06): verify_fragment at most 956,318 and verify_phase2_part 830,451, about 2,500 CU under the same margin cap (`docs/CLAIMS-v2.md` W92 and W93; source `v2-run/WP10-DEPLOY.md` WP10c). Litesvm and devnet count the same program, but the V61 figures are litesvm figures only.

**A fragment, piece by piece** (the cu-probe build, payment proof, log `26-measure-cu_v2.txt`): the fixed work (transcript replay and the DEEP precomputation) is 310,408 CU with the batch inversion of the layer-0 denominators, 302,378 without; a query then costs 157,204 CU on average with it (165,906 without). Four queries: 939,227 against 966,005. The batch inversion is what the program runs.

**Phase 2, piece by piece** (same log): digest 788, transcript replay 129,271, OOD values and public inputs 10,588; then periodic columns 196,304, resets 69,872, 1/Z_T 232,220, transition constraints 299,250, the 48 event denominators 196,930, and the event rows from 8,359 to 75,723 CU each. The AIR identity at z in one piece is 2,502,421 CU, 2.6 times the cap, hence the split of §9 into 4 parts. Four parts is the least count at these costs: part 0 alone is 942,137, and two event parts would carry the three's 2,121,851 CU less one part's fixed work of 140,647, so one of them would take at least 990,602.

### 11.2 Revision 1 estimates (profile R over F_p^3), kept as history

Primitives [M] (WP0f, litesvm, cargo-build-sbf 3.1.9, sbpf v0): Felt mul 76.933, Felt add 12.180, Felt inv 10,556.9, F_p^3 mul (Karatsuba) 663.171, F_p^3 × F_p 227.139, SHA-256 node 161, path level 168.417, SHA-256 at 0.5 CU per byte. The leaf model here is 128.5 + 0.5·(bytes), calibrated on the 65-byte node [D]. An F_p^3 add is 3 Felt adds, ~36.5 [D]. A canonicity check is ~15 CU per felt [E].

Per query [D] (operation counts of `verify.rs` × the primitives; parsing and loops [E]):

| Part | Option A (not taken) | Option B (decided) |
|---|---|---|
| domain point x_j and 1/x_j (two ~30-multiply exponentiations) | 4.6k | 4.6k |
| trace leaf (578 bytes, salt included) + 68 canonical felts + 9 levels | 3.0k | 3.0k |
| quotient leaf (418 bytes, salt included) + 16 canonical extension values + 9 levels | 2.6k | 2.6k |
| D̂ at x_j and -x_j (below) | 2 × 38.0k = 76.0k | 2 × 29.7k = 59.5k |
| FRI: 4 leaves, 26 levels, 5 folds | 12.3k | 12.3k |
| final polynomial at the layer-5 point (Horner, 31 steps) | 8.2k | 8.2k |
| loop and parsing overhead | 3.0k [E] | 3.0k [E] |
| **per query** | **~110k** | **~93k** |

D̂ at one point [D], counted on `deep_at` as written (A) and on the two-point form of §6.3 (B):

| Operation | Option A (not taken) | Option B (decided) |
|---|---|---|
| F_p^3 × F_p multiplies (31-term inner products) | 62 × 227.1 = 14.08k | 31 × 227.1 = 7.04k |
| F_p^3 adds (inner products, chunk sum, combine, + R(x)) | 78 × 36.5 = 2.85k | 46 × 36.5 = 1.68k |
| F_p^3 multiplies (8 chunk terms + 2 numerators + denominator product + num·inv) | 12 × 663.2 = 7.96k | 12 × 663.2 = 7.96k |
| `Ext3::inv`: 3 Frobenius (18 Felt mul) + 1 F_p^3 mul + 6 Felt mul + one Felt inv | 13.07k | 13.07k |
| **per point** | **~38.0k** | **~29.7k** |

Per fragment, fixed work [D/E]:

- Transcript replay: ~33k under A, ~28k under B. That is 8.6 KB absorbed, ~116 challenge blocks (~92 under B), the ratchets, and the canonicity checks of the 102 absorbed extension values. This is recounted with the checks; revision 1's ~28k counted the hash blocks only.
- The DEEP sums at z: 70 F_p^3 multiplies and adds, ~49k under A. Under B it is ~63k: the same 70 multiplies plus one inversion of (z·g - z).
- Account handling: ~10k [E].
- Total: ~92k (A), ~101k (B).

| Grouping | Option A (not taken) | Option B (decided) | Share of the 1.4M cap |
|---|---|---|---|
| **4 × 9 (chosen)** | **~1.08M** (92k + 9 × 110k) | **~0.94M** (101k + 9 × 93k) | ~77% (A), ~67% (B) |
| 3 × 12 | ~1.41M: **over the cap** | ~1.22M | ~101% (A), ~87% (B) |

WP0f showed that the previous model was off by up to +46% per query when it moved to the extension field. So these are estimates WP6 must measure. 4 × 9 fits under either option, with ~23% (A) or ~33% (B) margin, and costs one more transaction in the same slot and nothing in latency.

**Optimisations left open**, to measure in WP6:

- **Batch inversion** of the 18 layer-0 denominators of a fragment (Montgomery's trick; the verifier core inverts per point today, the prover already batches over the whole domain in `prover::deep_layer0`). It takes 3 F_p^3 multiplies per point plus one `Ext3::inv` per fragment: ~-22.2k CU per query and +13.1k per fragment [D]. With it, 4 × 9 is ~0.89M (A) or ~0.75M (B), and 3 × 12 is ~1.15M (A) or ~0.97M (B).
- **Lazy reduction** in the 31-term inner products. Accumulate the u128 products and reduce once per limb: ~-11k CU per query under A, ~-5.5k under B [E].
- **gamma'_c = mu·gamma_c** (question Q4, option A only): one inner product instead of two, ~-16.5k per query [D]. It conflicts with the letter of audit F02 (independent coefficients), so it needs a decision. Option B removes the same inner product without that conflict.

Phase 2 is not estimated here: it is the AIR's cost at z (Poseidon2 rounds and periodic columns in F_p^3), and WP5 owns it. The recombination with z^951 is about 34 F_p^3 multiplies (the power, then 8 products and 8 powers), ~23k. DESIGN-V2's figure is 0.35M to 0.5M for the whole pool transaction [E].

## 12. Hiding: the theorem, its counts, the simulator, the random-oracle residual

Vocabulary, as in the 2026-09-23 analysis. *Identical distribution*: an algorithm given the statement and no witness outputs a transcript whose law equals the honest prover's, for every witness. *Statistical distance ε*: the two laws differ by at most ε in total variation. No stronger word is used. This section is proven on paper, is not executed, and has not been reviewed outside the project. WP7 tests it (§12.7), and the external audit of the master plan reviews it before any public sentence relies on it.

### 12.1 What v1's devices could not give, and what replaces them

- **v1's lift column** is the only affine route into v1's quotient. Its slope depends on column 0 (witness and mask), so the full view is identically distributed only on a rank event E_A. The best v1 statement is 2^-52.92 per proof whose challenges pass a public rank check (THEORY §4.5 to §4.8). No prover change can make it exact. **v2: the randomized split (§6.2)** puts independent uniform randomizers t_i into the chunks through a public, invertible map. There is no rank condition left.
- **v1's randomizer column** was a trace column: opened at z and z·g, at g·x (v1 published next rows, F69), and reaching degree n - 3 only through its DEEP quotient. **v2: R** has no OOD value, is opened only at the FRI query points, and fills the whole FRI degree bound.
- **v1's next rows** were published (F69). **v2 opens no next row.** The points g·x_j that the quotient still fixes are counted in the mask from the start (§12.3).
- **v1's leaves were unsalted**, so its Merkle term rested on the leaves' own entropy (Lemmas 4 and 5 of THEORY §6). **v2 salts the trace and quotient leaves.**

Revision 1 of this spec copied the lift (2, then 3) and randomizer (3) columns. It would have inherited E_A. Revision 2 has no lift column and turns the 3 randomizer columns into R's coordinates.

### 12.2 The construction against HK24, and the two changes

HK24 (§18) proves a simulator with identical distribution against an honest verifier (their Theorem 7) for DEEP-ALI with the canonical split randomized by eq. (8). It needs witness randomizers of h >= 2(e·n_F + n_D) (eq. (10)), chunk randomizers of h_p >= n_F + n_D (eq. (9)), and the FRI mask R of Protocol 2: uniform on the batch degree bound, committed before the batching challenge, and opened only at the FRI query points (Lemma 2, the decoupling lemma). Here n_F = 1 (z; the translate z·g is the factor 2 in eq. (10)) and e = 4 (revision 6; e = 3 before). HK24 speaks of n_D query rounds; what its Lemma 1 needs is the number of domain points opened, and with pair leaves each query opens two, so n_D = 2q. At V61, n_D = 122: h >= 2(4 + 122) = 252 and h_p >= 123 (profile R: n_D = 72, e = 3, h >= 150, h_p >= 73).

**The Galois closure over F_p^4.** e enters eq. (10) as the size of the Galois closure of z over F_p: a base-coefficient column's value at z fixes its values at every conjugate of z. For F_p^4 the closure has at most 4 points, and fewer when z lies in a proper subfield. z is drawn from F_p^4 \ F_p (transcript SPEC §3), and the one proper subfield above F_p is F_p^2 = F_p[x^2] (the elements with c1 = c3 = 0; x^2 is a square root of 7, which is not a square in F_p). So z has 4 conjugates, or 2 when z ∈ F_p^2 (probability about p^2/p^4 = 2^-128 per draw); none lies in F_p, hence none in H or D0. The conjugates of z and those of z·g never coincide: z^(p^i) = g^(±1)·z for some 0 <= i < 4 gives, after applying the Frobenius until it returns to z, g^(±d) = 1 with d in {1, 2, 4}, false since g has order n = 4,096. The bound b >= 4q + 2e is an upper bound either way; a smaller closure only lowers what the mask must cover. What the subfield case changes is the law of T_c(z): T_c has base-field coefficients, so T_c(z) lies in F_p(z), which is F_p^2 when z does. Lemma 1 makes T_c(z) uniform on F_p(z), and a simulator must sample it there, not on all of F_p^4 (S_v2 step 2, §12.4; the test simulator `v2/vjs/tests/zk/sim.rs` does). With e = 3 the question did not arise: 3 is prime, so F_p^3 has no proper subfield above F_p.

Two changes keep every committed polynomial below degree n. Neither touches what the lemmas use:

1. **Row masks in place of v_H·r.** The mask part of a constrained column is Z_W·s, with s uniform of degree < b (THEORY Lemma 1). HK24 Lemma 1's proof needs only that the randomizer space maps onto the values at the Galois closure of the opened points. That holds for Z_W·F_p[X]_{<b} whenever b >= the closure's size, because Z_W and the closure's vanishing polynomial are coprime (no closure point lies in H; for F_p^4 see the paragraph above). The price is an AIR requirement (A4b below).
2. **Stride m = n - h_p in place of k̂.** HK24 Lemma 4's proof uses that the t_i are independent and uniform with h_p >= n_F + n_D, and that at a point p the map from (t_i(p)) to the chunk values is triangular with diagonal p^m ≠ 0. Neither depends on the stride. The price is the composition bound (A4c).

### 12.3 The counts, per column and per opened point

Counting unit: one base-field dimension. For a polynomial with F_p coefficients, a value at a point of D0 counts 1, and a value at z or z·g counts e = 4 (the Galois closure of each has at most 4 points, §12.2). For the chunks and R (F_p^4 coefficients) the unit is one F_p^4 value, with no closure factor. Counts are upper bounds: coinciding points only lower them. `zk.rs` pins every number. Profile V61 (q = 61, w_c = 61, n = 4,096):

| Polynomial | Coefficients | Per query: opened | Per query: fixed, not opened | OOD | Total the randomness must cover (q = 61) | Randomness it carries | HK24 bound | Margin at the minimum |
|---|---|---|---|---|---|---|---|---|
| each constrained column T_c (61) | F_p, degree < n | T(x_j), T(-x_j): 2 | T(g·x_j), T(-g·x_j): 2, through the recombined quotient at ±x_j | T(z), T(z·g): 2 × 4 = 8 | **4q + 8 = 252** base dims | b = 252 mask rows (`WITNESS_ROWS` = 3,844) | eq. (10): 2(e·n_F + n_D) = 252 | 0 at b = 252 |
| R (4 mask columns, one F_p^4 polynomial) | F_p^4, degree < n | R(x_j), R(-x_j): 2 | none | none | 2q = 122 F_p^4 values (488 base dims) | all 4,096 F_p^4 coefficients (16,384 base dims): every row random | Lemma 2: uniform on the whole FRI bound (not a count) | not a count: no row of R may be fixed |
| each chunk ĉ_i (8) | F_p^4, degree < n | ĉ_i(x_j), ĉ_i(-x_j): 2 | none | ĉ_i(z): 1 | 2q + 1 = **123** F_p^4 values; k - 1 = 7 of the 8 chunk values are free at each point: 7 × 123 × 4 = **3,444** base dims | t_1..t_7: 123 F_p^4 coefficients each (3,444 base dims) | eq. (9): n_F + n_D = 123 | 0 at h_p = 123 |
| D̂ = D + R (FRI layer 0) | F_p^4, degree < n | D̂(±x_j): computed from the rows above, not sent | none | none | not applicable: computed, not sent | R | Lemma 2 | not applicable |
| FRI layers 1 to 4 and the final polynomial | F_p^4 | 1 sibling per committed layer | none | none | 244 siblings + 128 coefficients | covered by R through Lemma 2 | not applicable | the final polynomial is sent whole: public, and the simulator builds it |

**The IOP view in all** [D]: 61 × (122 + 8) + 488 + 4 × 8 × 123 + 4 × (244 + 128) = 7,930 + 488 + 3,936 + 1,488 = **13,842 base-field dimensions** (upper bound, `ProfileV61::VIEW_DIMS`; `tests/wire.rs` counts every byte of a V61 proof to that number). With b = 252 the witness keeps at most 3,844 rows per column, which is what the VJS AIR declares. Salted leaves: 2 × 2^16 = 131,072.

Profile R's counts (q = 36, e = 3): b = 150, h_p = 73, 7 × 73 × 3 = 1,533 free chunk dimensions, 4,914 base dimensions in the view; V48's and V36's are in §19.3 and §19.5.

### 12.4 Theorem H (IOP level)

Numbers in this subsection are profile R's as revision 5 wrote them; at V61 read e = 4, b = 252, h_p = 123, q = 61, 130 OOD values, 65-felt rows, a composition bound of 31,907 and 128 final coefficients (§2, §12.3). Steps 1 and 2 of the simulator and step 1 of the proof are written for both fields.

**Setting.** The IOP view is every field element an honest verifier reads: the 70 OOD values; per query, the two trace-tree rows (62 constrained felts and 6 mask felts), the 16 chunk values and the 4 FRI siblings; and the 32 final coefficients. Merkle caps and paths, salts, the nonce and the statement salt belong to the compiled proof (§12.5). A challenge tuple is ch = (alpha_0..63, z, the DEEP coefficients with beta_0, beta_1..beta_4, the 36 positions).

**Assumptions.**

- **A1 (randomness).** The mask rows of every constrained column, all 3n entries of the mask columns, the 7 × 73 coefficients of the t_i and the leaf-salt seed are independent and uniform: CSPRNG output, felts by rejection sampling. That the CSPRNG output is indistinguishable from uniform is the only computational assumption at the IOP level.
- **A2 (witness).** The witness satisfies the AIR on its rows.
- **A3 (honest verifier).** The challenges are independent of the prover's randomness. In the non-interactive proof they are random-oracle outputs on fresh commitments (§12.5).
- **A4 (AIR shape, WP5).** (a) The constraints read rows at offsets 0 and 1 only, plus public periodic columns. (b) Every constrained column has b >= 150 mask rows that no transition or boundary constraint reads, so the AIR holds for every value of them. (c) The composition polynomial has degree < 7,681. (d) No constraint reads the 3 mask columns.
- **A5 (view).** The wire carries exactly §7. There are no next-row openings. R has no OOD value and no DEEP term, and is opened only at ±x_j. The chunks are opened only at ±x_j and z.

**Theorem H.** Under A1 to A5, there is an algorithm S_v2, polynomial in n and q, that takes the public inputs and ch and never the witness, and outputs a transcript with exactly the distribution of the honest IOP view, for every witness satisfying the AIR and every ch. The statistical distance is 0: there is no rank condition and no excluded event. The same holds for the joint law of (challenges, view) when the challenges follow the protocol's laws.

**Proof (sketch; HK24 Lemmas 1, 2 and 4 with the changes of §12.2).**

1. *Trace block.* Let P be the Galois closure of {z, z·g} ∪ {±x_j} ∪ {±g·x_j}. It has at most 2e + 4q points (150 at R; 252 at V61, where §12.2 gives the F_p^4 argument), and none lies in H. z ∉ F_p. D0 = 7·<omega> misses <omega>, which contains H. And z, z^p, z^(p^2), z·g, (z·g)^p, (z·g)^(p^2) are pairwise distinct. z has degree 3 over F_p, so its three conjugates differ. A conjugate of z·g equal to one of z would need z^(p^i) = g^(±1)·z for i = 1 or 2. Both cases reduce to z^p = g^(±1)·z, and then z = z^(p^3) = g^(±3)·z, so g^3 = 1, which is false (g has order 1,024). By §12.2 change 1 and HK24 Lemma 1, the values of each constrained column at P are uniform on F_p^(4q) × F_p(z)^2 whenever b >= |P| (F_p(z) = F_p^3 at R; F_p^4, or F_p^2 when z lies in that subfield, at V61). They are independent across columns and of everything below. The published values and the fixed values T(±g·x_j) are coordinates of this block.
2. *R at the query points.* R is uniform on F_p^3[X] of degree < 1,024, and at most 72 points are opened, so (R(±x_j)) is uniform on (F_p^3)^72, independent of step 1.
3. *Chunks.* At each p in {z} ∪ {±x_j} (at most 73 points), q(p) is a fixed function of the step-1 values at p and g·p (A4a) and of public data. The values (t_i(p)) at the at most 73 points are uniform (Vandermonde over F_p^3, h_p = 73). The map from them to (ĉ_0(p), …, ĉ_6(p)) minus q's blocks is triangular with diagonal p^m ≠ 0. So these 7 values per point are uniform and independent of steps 1 and 2. ĉ_7(p) = p^(-7m)·(q(p) - sum_{i<7} p^(i·m) ĉ_i(p)) is then fixed (§12.2 change 2, HK24 Lemma 4).
4. *FRI.* D is a fixed function of the committed polynomials and ch, of degree < n - 1. Given steps 1 to 3 and R(±x_j), R is uniform on {R' : deg R' < 1,024, R'(±x_j) = given}. So D̂ = D + R is uniform on A = {F : deg F < 1,024, F(±x_j) = D(±x_j) + R(±x_j)}, whatever D is (HK24 Lemma 2, for the fixed batching coefficients). The siblings and the final polynomial are a fixed function of D̂ and the betas.

The honest view therefore has this law: steps 1 to 3 as described, and step 4 the push-forward of Uniform(A). S_v2 samples exactly this law. □

**The simulator S_v2** (input: public inputs and ch; no witness, trace, mask, randomizer or salt):

1. Points: X_o = {±x_j} and X_i = {±g·x_j} from the positions, and z, z·g. Coinciding points merge (a repeated position, or g·x_i = ±x_j).
2. For each constrained column: uniform values at X_o ∪ X_i, and uniform T(z), T(z·g) in F_p(z): F_p^3 at R; at V61 F_p^4, or F_p^2 = {c0 + c2·x^2} when z lies in it (§12.2).
3. R(y) uniform in the extension field (F_p^3 at R, F_p^4 at V61) for y in X_o.
4. For p in {z} ∪ X_o: q(p) from the AIR, using the step-2 values at p and g·p. Then ĉ_0(p)..ĉ_6(p) uniform in F_p^3, and ĉ_7(p) solved from the recombination.
5. D̂(y) = D(y) + R(y) for y in X_o, by the verifier's formula.
6. D̂* uniform in A (the interpolant of the X_o values plus Z_{X_o} times a uniform polynomial of degree < 1,024 - |X_o|). Fold it with beta_0..beta_4 over the full layers, read the siblings at the positions, and take layer 5 in coefficient form as the final polynomial.

Every relation anyone can evaluate on the view holds with probability 1 in both laws. That covers the phase-2 identity at z, and the per-row identity when a fixed point is also opened: g·x_i = ±x_j, in about 7% of proofs [D] (630 pairs × 4 residues out of 32,768). It also covers the fold and terminal checks, and the low-degree relations of layer 4. v1's simulator missed the per-row identity (F69). Here step 4 imposes it by construction.

**Several proofs of one witness.** Each proof draws fresh randomness (A1). So N honest proofs of one witness have the law of N independent runs of S_v2, and nothing accumulates at the IOP level (LEAK-LEDGER A11, for v2). The compiled residual of §12.5 adds up over the N proofs. Reusing a mask row, a randomizer or a salt seed across proofs voids this. WP7 tests for reuse.

### 12.5 The compiled proof: the random-oracle residual

**Model.** SHA-256 is a random oracle that the simulator may program, as in BCS16 (§3.2 salted Merkle leaves, Lemma 3.4, Lemma 7.5). It is the model in which the Fiat-Shamir soundness of this system is argued as well. The distinguisher is classical, makes q_H oracle queries, and receives the proof bytes.

**S_v2^ROM.**

1. Sample the challenges with the protocol's exact laws: alpha, z uniform on F_p^3 \ F_p, the DEEP coefficients, the betas, the positions. Sample the nonce ν as the index of the earliest success of independent 2^-16 trials.
2. Run S_v2.
3. Trace and quotient trees. Each opened leaf is the salted hash of the simulated values with a fresh uniform salt. Each unopened leaf is the salted hash of zeros with a fresh uniform salt. Build the caps.
4. FRI trees: honest, from D̂*, unsalted.
5. Program H so that the replay yields the sampled challenges: the challenge-stream blocks of every challenge step (their inputs contain the current state, which contains fresh caps), and the proof-of-work outputs for nonces 0..ν (failures below ν, a success at ν).
6. Serialise.

**Theorem H-ROM.** For every distinguisher making q_H queries, the real and simulated proof strings are at statistical distance at most

```
eps_ROM <= q_H · N_u · 2^-256  +  q_H · (N_P + ν + 2) · 2^-256  +  q_H^2 · 2^-256
```

- N_u <= 2 · 2^14 = 2^15 unopened salted leaves. A real unopened leaf differs from the simulator's only through its preimage, which contains a 32-byte salt nobody else knows. Telling them apart needs a query on that exact preimage.
- N_P ≈ 2^7 programmed challenge blocks, plus the ν + 1 proof-of-work points (nonces 0..ν; ν has mean 2^16), plus one term for the salt seed when the salts are derived (§4).
- q_H^2 · 2^-256 is the generic collision term of a 256-bit hash, carried over from THEORY §6.5.
- The FRI trees add nothing. Their leaves are a deterministic function of D̂, and D̂ has the same conditional law given the view in both worlds (Lemma 2). This is why they carry no salt.

Numerically: at q_H = 2^64 the three terms are 2^-177, about 2^-176 and 2^-128, so eps_ROM ≈ 2^-128. At q_H = 2^80, eps_ROM ≈ 2^-96. These are distances between the laws of real and simulated proofs, not soundness levels. For comparison, v1's bound is about 2^-51 per certified proof at q_H = 2^64 (THEORY §6.5). A rank-condition term and unsalted quotient leaves dominate it, and v2 has neither.

**Not covered.** A quantum-random-oracle version is not derived here. Theorem H itself is information-theoretic and holds against any adversary. A one-way-to-hiding argument is expected to lose about a square root on the leaf term, which is one reason for 32-byte salts rather than 16 (Q13). The prover is not constant-time (WP2 F3, Q9). Everything that a transaction reveals outside the proof bytes (accounts, fee payer, timing, the pool instruction) is also outside the scope: those are other properties.

### 12.6 What must never happen (each bullet but the last voids Theorem H; the last one voids Theorem H-ROM of §12.5)

- A constrained column with fewer than 150 mask rows, or a constraint that reads a mask row. (`prove` refuses an AIR that declares more than 874 witness rows; that no constraint reads a mask row is WP5's to show.)
- An AIR window wider than two rows. Each extra row offset adds 2q + 3 base dims per column.
- A t_i with fewer than 73 coefficients, or t_i reused across proofs.
- A row of R fixed, R opened anywhere but ±x_j, R given an OOD value, or R entering a DEEP quotient.
- A next-row opening put back on the wire, or any other extra opening. A new opened point must enter §12.3 before it enters the wire.
- A salt failure: the salt seed revealed; the salt of an unopened leaf revealed; a salt or a seed reused across leaves or across proofs; a salt derived from public data. The salts of the opened trace and quotient leaves travel in the proof by design (§4, §7: `Q_TRACE_SALT`, `Q_QUOT_SALT`), so a check written from this bullet must not flag them. These failures void the random-oracle residual of §12.5 (Theorem H-ROM). They do not touch the IOP-level Theorem H, whose view contains no salt.

### 12.7 What WP7 measures (tests to run once the CPU is free)

Each test prints a positive control, so an instrument that always answers "ok" is caught.

- **V1, coverage of the v2 wire** (the instrument that would have caught F69). Every field element of the wire lands in exactly one named coordinate: 70 OOD values; per query 62 + 6 felts, 16 chunk values and 4 siblings; 32 coefficients; 4,914 base dims. *Mutation:* a next-row block added gives a count mismatch.
- **V2, Lemma 1 over the Galois closure.** For each constrained column, at real positions and z, the evaluation matrix of its mask rows at the closure has rank 150. *Mutation:* b = 149 gives rank 149.
- **V3, chunk randomizers.** The Vandermonde at the at most 73 points has rank 73. *Mutation:* h_p = 72 fails.
- **V4, the split.** On honest proofs, sum z^(i·951) ĉ_i(z) = q(z) and every chunk has degree < n. `tests/skeleton.rs` checks the split at a point, and `tests/round_trip.rs` checks phase 2 on honest proofs of the test AIR.
- **V5, decoupling.** R's 3n values come from the CSPRNG (a provenance guard like v1's `mask_api.rs`). *Mutations:* one row of R fixed makes one linear functional of D̂ witness-dependent, which a two-witness test detects. R also opened at z moves the V1 count.
- **V6, relation battery.** On honest proofs and on S_v2's output: the phase-2 identity, the per-row identities at coincidences, the folds, the terminal check and the low-degree relations of layer 4. Every residual must be exactly 0.
- **V7, S_v2 through the verifier.** With a test-only `Sha256` backend that answers programmed points, the simulated proof must verify in all 4 fragments and in phase 2.
- **V8, distribution tests** (secondary: they cannot see an algebraic identity). Collision, one-sample χ² on the top byte, and Kolmogorov-Smirnov, honest against S_v2. *Negative control:* all-zero masks must fail.
- **V9, reuse.** Two proofs of one witness share no 8-byte word at an equal offset outside the structural constants. Salts differ across leaves and proofs.

Already in WP4, at the level of the wire format and the prover: V1's count (`tests/wire.rs`: every byte in exactly one named field, 4,914 base dims, and a next-row block moves the count), V4 (above), V9 (`tests/wire.rs`, with a positive control: the same randomness twice shares every word), and a provenance guard for the prover's own draws (`tests/randomness.rs`). The guard recomputes the trace cap from the witness rows and a replay of the documented draws (the mask rows and R included), the quotient cap and ĉ_j(z) from the split with the drawn t_i, and the FRI caps from the folds of D̂, each with a positive control. Perturbing only the mask-row draws moves the trace cap; perturbing only the randomizer draws moves the quotient cap and ĉ_j(z), and nothing drawn before them. That is the provenance part of V5 for R, and the same guard for the mask rows and the t_i. It is not V2, V3 or the two-witness test of V5, which stay WP7's. Mutation runs show that each can fail while the round trip stays green (`v2-run/logs/v2c-wp4-resume/mutations-final/`): constant salts are caught by `tests/merkle_caps.rs`, the skeleton's salted-leaf test and V9; a fixed R by V9, the salt replay and the recomputations; mask rows kept at zero with the same draws, zero chunk randomizers, t_1 kept alone, or the top coefficient of every t_i dropped, by the recomputations and the perturbation tests. WP7 owns the rest of the list and the statistical tests.

## 13. Soundness

**Profile V61 (revision 6).** From `tools/security-levels` (`cargo run -- --terms`, log `D:/Protocol-01-runs/frontier-2026-11-03/logs/ext4/17-calc-terms.log`, 2026-11-03; `--check` prints "docs/SECURITY-LEVELS.md is current", log `17-calc-check.log`), truncated to two decimals, union bound over every term, classical figures in the random-oracle model. The shape: n = 4,096, w = 65 committed columns (61 constrained, plus R's 4), k = 8, rate 1/32, |D0| = 131,072, q = 61, g = 20, e = 4, 5 folds to a final polynomial of 128 coefficients on 4,096 points, L = 70, C <= 256.

- **Johnson, BCIKS20 (theorem, the headline):** 171.02 (m = 34) as an IOP figure; 128.00 with the SHA-256 cap. **Quantum line (CMS19: half, capped at 256/3):** 85.33, the cap.
- **Johnson, BCHKS25 (theorem, 2025, informational):** 172.39 (m = 656) as an IOP figure, 128.00 with the cap; quantum 85.33.
- **Unique decoding (theorem):** 78.28; quantum 39.14.
- **Conjectured (repository formula; strong forms of the proximity-gaps conjecture it assumes had counterexamples published in 2025):** 236.60 as an IOP figure, 128.00 with the cap; quantum 85.33.
- **Johnson BCIKS20 terms:** ALI 240.39, DEEP point 233.22, FRI batching 174.20, FRI queries plus grinding 171.19. The query term binds; the field terms are now above it, which F_p^3 could not give (the FRONTIER calculation of the run).

`tools/security-levels/tests/v2_format.rs` holds the calculator's profile V61 to the crate's pins and recomputes q: 61 is the smallest q whose quantum line reaches 256/3 at g = 20, and q = 60 does not. `docs/SECURITY-LEVELS.md` is regenerated by the calculator and `--check` passes; whether profile V61 should be published there is a question for the founder (lane report).

**Profile R (revisions 1 to 5, retired).** The figures below are profile R's, kept as its record.

Figures come from `docs/SECURITY-LEVELS.md`, regenerated by `tools/security-levels` for this format (2026-09-23, logs `53-calculator-write.log` to `58-calculator-terms.log` in `v2-run/logs/v2c-wp4/`; regenerated again on 2026-09-26 after a wording fix that moved no figure, logs `11-calc-write.log`, `12-security-levels-doc.diff` and `53-calculator-terms.log` in `v2-run/logs/v2c-wp4-resume/`), truncated to two decimals, each with its regime, union bound over every term. The calculator models this format: n = 1,024, w = 34 committed columns (w_c = 31, plus R's 3), k = 8, rate 1/32, q = 36, g = 16, e = 3, **r = 5 folds** to a final polynomial of 32 coefficients on 1,024 points, **L = w_c + k + 1 = 40**. `tools/security-levels/tests/v2_format.rs` reads this crate's `params.rs` pins and fails if the calculator's profile R differs from them; `tests/independent_values.rs` there pins every term against an independent recomputation (`WP4-calc-indep.py`, log `50-calc-indep.log`; re-run on 2026-09-26 with identical output, resume log `54-calc-indep.log`).

- **Johnson, BCIKS20 (theorem, the headline):** 105.42 (m = 57), classical, in the random-oracle model.
- **Johnson, BCHKS25 (theorem, 2025, informational):** 105.92 (m = 1108).
- **Unique decoding (theorem):** 50.39.
- **Conjectured (repository formula; strong forms of the proximity-gaps conjecture it assumes had counterexamples published in 2025):** 174.60 as an IOP figure, 128.00 with the SHA-256 cap of the random-oracle model.
- **Quantum (CMS19: half of the classical figure, capped at 256/3 by SHA-256):** 25.19 under unique decoding, 52.71 under Johnson BCIKS20, 52.96 under Johnson BCHKS25, 85.33 under the conjecture.

The D1 condition holds: the Johnson BCIKS20 figure stays at or above 100, so q stays at 36 (the fallback would have been q toward 47, profile R-128: 128.36 in the same format). Three inputs stay [E] until WP5: k = 8, w_c = 31 and C <= 64; the calculator is re-run on the real AIRs at the end of WP5.

**What changed against the D1-gate model** (DESIGN-V2: w = 36, L = 44, 10 folds; 105.42 at m = 56 under Johnson BCIKS20). The calculator test `the_compact_v2_format_moves_r_by_what_spec_13_predicts` checks items 1 and 2 at m = 56.

1. **5 folds instead of 10.** The final domain is 1,024 points with a degree bound of 32, so the rate stays 1/32. The fold rounds are separate terms of the union bound, so removing five of them removes five fold terms and adds none: at a fixed m the Johnson fold term gains exactly one bit (the summed arities halve). The query term depends on the rate, on rho+ and on q, all unchanged.
2. **L.** The batch is the affine space R + span{f_i}: R enters with coefficient 1 (HK24 eq. (2), Aurora's masked low-degree test), and the calculator counts the offset as one more function. Option B (decided): L = w_c + k + 1 = 40. Against the gate's 44, the batching term, which scales with (L - 1/2), moves by +0.14 bit (log2(43.5/39.5)) at a fixed m. Option A would have given L = 71 and about -0.70 bit. The conjectured field floor counts L + 1 as well.
3. **rho+ = (n + 2)/|D0| is unchanged.** Every committed polynomial has degree < n: the row mask keeps the trace below n, the stride keeps the chunks below n, and R has degree < n. Revision 1 would have needed the same. HK24's own route (degree n + h) would have changed rho+ and cost one more FRI commitment.
4. **The DEEP identity's degree in z** is at most (k - 1)·m + n + deg Z (Z the constraints' zerofier), below the calculator's k(n + 1) + n - 1. The calculator's term stays an upper bound.
5. **Nothing else.** The salts do not enter soundness. The t_i are part of the committed chunks, and the verifier's check is the same identity whatever the chunks are. R is committed in the trace tree, before every challenge, as HK24 Protocol 2 requires.

The calculator's batching and field-floor terms are the formulas written for the powers of one challenge; v2 draws independent coefficients (audit F02) and adds R with coefficient 1. The regenerated document states both, and the affine offset R, as its assumption A9: the formulas are applied with L = 40, R counted as one more function, and no separate bound for independent coefficients is used.

## 14. What is reused from v1, and what changes

**Reused** (sound, measured in v1):

- pair leaves and Route C (`build_trace_pair_merkle_tree`);
- the coset LDE with h = 7 (B7);
- the quotient chunks committed in one pair tree (B2), now randomized;
- DEEP over the committed values (B1), with its prover-side degree assert;
- the boundary fold into Q (C2);
- grinding after the final polynomial (H9);
- the leaf and node tags;
- the NTT LDE (WP0d);
- the row mask, gated off by the constraints (v1's uniform masking, `docs/UNIFORM-MASKING-2026-09-11.md`), at 150 rows or more;
- query positions as the terminal challenge.

**Changed:**

| v1 | v2 |
|---|---|
| base-field challenges `u64 % p` | F_p^3 challenges by rejection sampling |
| OOD in F_p | OOD at z in F_p^3 \ F_p |
| four trace rows and two paths per query (g·x rows included, F69) | two rows in one leaf, one path, no g·x; the fixed points counted in the mask |
| a lift column (witness-dependent slope, rank condition E_A) | none: the randomized split, HK24 §4.1 |
| a randomizer column (opened at z, z·g, g·x; degree n - 3 in FRI) | R: 3 mask columns, opened only at ±x_j, added with coefficient 1, uniform on the whole FRI bound |
| q = sum X^(jn) Q_j, the unique blocks | q = sum X^(951·i) ĉ_i with telescoping t_i |
| unsalted leaves | 32-byte salts in trace and quotient leaves |
| lo and hi of every FRI pair | sibling only |
| full paths, one root per tree | caps of height 5 |
| length varies by circuit (74 to 95 KB) | one length, 98,496 bytes |
| one or two monolithic verify instructions | 4 order-free fragments + Finalize by CPI |
| SHA-256 of the public inputs, no submitter | salted digest bound to the submitter and the deployment |
| tree id absent from leaves | tree id in every leaf |
| full view: statistical, 2^-52.92 per certified proof | full view: identical distribution (Theorem H) |

## 15. Open questions

| # | Question | Recommendation |
|---|---|---|
| Q1 | Fragments: 4 × 9 or 3 × 12 | 4 × 9: ~1.08M (A) or ~0.94M (B), under the cap either way. 3 × 12 is under the cap in three cases (B: ~1.22M, 87%; A with batch inversion: ~1.15M, ~82%; B with batch inversion: ~0.97M, ~69%) and over it only under A without batch inversion (~1.41M). A margin rule decides, not the cap: only B with batch inversion keeps a margin comparable to 4 × 9's (WP0f found the previous model off by up to +46%). 4 × 9 stays the default until WP6 measures |
| Q2 | Folds: 5 (final 32 coefficients) or DESIGN-V2's 10 | **Closed: 5.** 20 KB smaller, fewer CU, no fold term added. The condition is met: the calculator re-run with 5 folds and L = 40 gives 105.42 under Johnson BCIKS20 (§13) |
| Q3 | Lift columns: 2 or 3 | **Closed: none.** The randomized split replaces them (§12.1) |
| Q4 | gamma'_c = mu·gamma_c (option A only; ~-16.5k CU per query) | **Closed with Q12:** option B has no gamma'_c, and gives the same saving without the conflict with audit F02 |
| Q5 | CU padding | none (§10) |
| Q6 | beta_0 inside the DEEP draw, or a transcript step "fold without commitment" in p01-transcript-v2 | either is sound; a dedicated step is clearer and costs WP3 one enum value and new vectors |
| Q7 | Insert race: C6v2 proves old_root → new_root, so two concurrent inserts invalidate one another and the loser must re-prove | acceptable at today's traffic (~3-4 deposits a day); WP8 decides whether to queue |
| Q8 | Chunk upload needs transaction v1 (26 × 3,840 B). The legacy fallback is ~99 transactions of ~1,000 B | keep the v1 client path (`txv1.ts`); the fallback stays for wallets |
| Q9 | The prover is not constant-time (WP2 F3) | out of WP4 scope; WP9 decides whether the prover needs it |
| Q10 | `deployment` = the consuming program id (zk_shielded), seen by the verifier through the consumer PDA signer | confirm (WP3 left the field "to confirm or remove") |
| Q11 | C6v2's 3 padding felts of public inputs | keep (uniform Finalize data); the verifier refuses non-zero padding |
| Q12 | DEEP: separate gamma_c and gamma'_c (option A, L = 71) or one two-point quotient per column (option B, L = 40) | **Closed: option B** (founder decision 2026-09-23), implemented. Revisit only if it breaks Theorem H or soundness, with the reason written down. How each option interacts with the construction is set out after this table |
| Q13 | Leaf salt: 32 bytes or 16 | 32: leaf term q_H·2^-241 instead of q_H·2^-113, and room for a square-root loss in a quantum analysis. It costs 1,152 bytes per proof, still 26 chunks |
| Q14 | Mask rows b: exactly 150 or with a margin | WP5 picks b >= 150 from its row budget. A margin keeps the theorem valid if q or the AIR window grows (each extra query needs 4 more rows), at one witness row per extra mask row |
| Q15 | k = 8 needs a composition degree < 7,681; k = 9 allows < 8,632 | WP5 bounds the degree. k = 9 costs 1,752 bytes and a **27th chunk** (§7), one more OOD value and one more delta |

**Q12, how each option interacts with the construction (decided: option B).**

- **What is the same under both options.** Theorem H holds unchanged. D is computed by the verifier's formula from the view, and R decouples FRI from D whatever D's form is. The mask counts are unchanged (150 per column, 73 per chunk randomizer, R on the whole bound), because the fixed points g·x_j come from the quotient, not from DEEP. The 70 OOD values, the wire format and the proof size are unchanged too.
- **What differs.**
  - L for the calculator: 71 (A) against 40 (B).
  - The DEEP draw: 71 coefficients (A) against 40 (B), which changes `NUM_DEEP_COEFFS`, `deep.rs` and the transcript vectors.
  - The CU: ~110k (A) against ~93k (B) per query.
  - The degree of D's trace part: n - 2 (A) against n - 3 (B). This mattered for v1's randomizer and does not matter for R.

## 16. What WP5, WP6, WP7 and WP9 must do

**WP5.** The value pool replaced C6v2 and C7v2 by the VJS of profile V48 (SPEC-DELTA-V2-VALUE §13). The rules below hold for it with V48's numbers (§19): at least 198 mask rows per constrained column, at most 3,898 witness rows, a composition degree below 32,089 for k = 8. WP5 sets w_c in `params.rs` (`V48_CONSTRAINED_COLUMNS`) and in the calculator (`V2_VJS_CONSTRAINED_COLUMNS`); q, the fragments and every pin follow, and `tools/security-levels/tests/v2_format.rs` fails until both agree and q is the calculator rule's. The V48 test AIR (`test_air::TestVjsAir`) is the worked example at that shape. Lay the AIR out for V48: the V36 fallback (§19.5) takes the same AIR unchanged, since it asks fewer mask rows (150) and allows a larger composition degree (below 32,257).

**WP5 (the AIRs of C6v2 and C7v2, as written for profile R).**

1. Read rows at offsets 0 and 1 only (T(X), T(g·X)), plus public periodic columns (A4a).
2. Give every committed constrained column at least 150 mask rows. `prove` fills them from its `Csprng`: the AIR declares its witness rows (`AirProver::WITNESS_ROWS`, at most 874; the mask rows are rows WITNESS_ROWS..n of every column), and its trace builder returns those witness rows only. No transition or boundary constraint may read the mask rows: gate them off, including the transitions into and out of the mask block and the wrap-around (A4b). Three rules follow:
   1. Every committed column keeps at least 150 rows that no constraint reads.
   2. A column that the AIR would constrain on every row must be restructured so that those rows stay free: move its data, split it over more columns, or grow n.
   3. Only a column whose values are the same public data for every witness (constants, round selectors, the mask-row gate) may become a public periodic column, and a public periodic column is not committed. Witness data never becomes a public column: Theorem H (A1, A4b) covers committed columns that carry at least b unread uniform rows, and nothing else.
3. Keep the witness within 1,024 - b rows (874 at b = 150), gate rows included, and pick b (Q14).
4. No lift columns and no randomizer columns: the three mask columns belong to the prover, not to the AIR (A4d).
5. Bound the composition polynomial's degree below 7,681 and state the bound. Above it, k = 9 (Q15).
6. Implement `AirV2::quotient_at_z` over the 31 constrained columns, and `AirProver`: `WITNESS_ROWS`, and `composition_on_lde`, q on D0 in natural order, from the constrained columns' LDE (`prover::TraceLde`: `cur`, `next` = position + 32, `x`). The prover interpolates it and refuses a degree of 7,681 or more. `test_air.rs` is a worked example of both halves (gated transitions with a zerofier of the enforced rows, boundary constraints on row 0). Run the tests of `tests/randomness.rs` and `tests/verifier_checks.rs` on each real AIR as well: the commitments recomputed from the witness rows and a replay of the documented draws, and the phase-2 refusal inside `finalize`. Confirm w_c, which moves `params.rs` and the `layout.rs` pins (§7 variants).
7. Put boundary constraints on witness rows only.

**WP6 (the verifier-v2 program).** For profile V48: a 176,416-byte buffer (the proof, two 1,344-byte records, the 64-byte header), 46 chunks, 8 fragments of 6 queries, 130 OOD values, 64-felt rows, and the leased buffers of §10.1 (`lease.rs`) beside the per-flow buffer. For the V36 fallback (§19.5): a 136,096-byte buffer, 36 chunks, 6 fragments of 6 queries, the same rows and OOD values. The items below were written for profile R.

1. Parse the 98,496-byte format (§7): 34-felt rows, two salts per query, 70 OOD values. The buffer is 98,560 bytes, with 26 chunks, the last one 2,496 bytes.
2. Hash the salted trace and quotient leaves as H(0x00 ‖ id ‖ salt ‖ lo ‖ hi) and the unsalted FRI leaves as before. Salts get no canonicity check. `tests/merkle_known_answers.rs` holds the leaves, nodes and caps of a real proof, rebuilt from raw SHA-256 and §4 alone.
3. Run DEEP over the 31 constrained columns only, option B (`deep::deep_fraction`). Add R(x) = F_p^3(r0, r1, r2) from the row's last three felts to get D̂, and fold D̂. R gets no OOD value and no DEEP term.
4. Phase 2: recombine the chunks with stride 951 (`recombine_quotient`).
5. Measure the CU: batch inversion, lazy reduction, 4 × 9 against 3 × 12 (Q1), and phase 2.
6. Keep the fragment, receipt and Finalize envelope of §8 to §10 unchanged.
7. Test with real proofs before WP5: the `test-air` feature gives honest proofs of this exact shape (`test_air::TestSpendAir`, `TestInsertAir`, `HashDrbg`), and proofs with one deliberate defect (`prover::prove_with_fault`) for the program's negative tests: a final polynomial that disagrees with the last fold must fail the terminal check. The program must never accept a test-AIR proof: no `TestAir` in its AIR table, and `test-air` only in dev-dependencies.

**WP7 (the hiding evidence).** V1 to V9 of §12.7, as CI tests over several witnesses and real query layouts, not a hand-run `#[ignore]`. For profile V48 they run at n = 4,096 with at least 198 mask rows and the real VJS query layouts (SPEC-DELTA-V2-VALUE §12.6; the counts are in §19.3), and for the V36 fallback, if it is ever used, with at least 150 (§19.5). Plus the mutations named there. Then have §12 reviewed by the external audit before any public sentence relies on it.

**WP9 (the clients).** For profile V48, `prove` draws 61 × 198 mask-row felts, R's 3 × 4,096 values and 7 × 97 × 3 randomizer felts per proof at w_c = 61 [D, `tests/merkle_caps.rs` counts them], and the upload is 46 chunks; for the V36 fallback, 61 × 150 mask-row felts, the same R and 7 × 73 × 3 randomizer felts, and 36 chunks. Implement `Csprng` over the platform CSPRNG (felts by rejection sampling) and hand it to every `prove` call. `prove` draws from it, fresh for every proof, the mask rows, R's 3 × 1,024 values, the 1,533 felts of the t_i, the leaf-salt seed and the statement salt. Never log or persist the seed. Upload 26 chunks.

**WP3 (transcript) and the calculator lane.** WP3 needs no change beyond the counts of §5. The calculator models this format since WP4 (§13): 5 folds, a final polynomial of 32 on 1,024 points, L = 40, and the DEEP degree kept.

## 17. Gate: what was run, and what a gate re-runs

What WP4b ran is in §20. Everything below ran in the worktree of branch `v2-dev`, with `CARGO_TARGET_DIR` outside the repository and rustc 1.98.1. Round 0 ran on 2026-09-23 (logs `v2-run/logs/v2c-wp4/`, numbered). The findings of the two round-1 verifiers were repaired on 2026-09-23 (`v2-run/logs/v2c-wp4-fix-r1/`; that run stopped before its final re-run), and the repair was finished and everything re-run on 2026-09-26 (`v2-run/logs/v2c-wp4-resume/`, "resume log" below). The gate of 2026-09-26 (`v2-run/logs/v2c-wp4-gate-r1/`) found three mutants that every test let through; tests for them were added the same day and everything was re-run (`v2-run/logs/v2c-wp4-fix-r2/`, "fix-r2 log" below). The crate is a member of the `v2/` workspace; its own `[workspace]` and `[profile]` tables and `.gitignore` are gone, and `v2/Cargo.lock` gained the one `p01-compact-v2` entry (no version moved).

1. `cargo test --manifest-path v2/Cargo.toml --workspace --release --all-features --locked`: 196 passed, 0 failed, in 41 test binaries (fix-r2 log 30), of which 66 in this crate. Its test files:
   - `skeleton.rs` (12): layout numbers, transcript shape, domains, one fold, the final polynomial, a Merkle walk, salted leaves, the hiding counts, R in a row, the DEEP draw, option B against its definition, the randomized split.
   - `round_trip.rs` (12): honest proofs of both shapes verify in the 4 fragments and in phase 2 at exactly 98,496 bytes; phase 2 refuses another submitter, deployment, public inputs, circuit or receipts; the prover refuses a witness that breaks the AIR and accepts any mask-row value; it refuses a composition of degree exactly 7,681 and proves one of degree 7,680, refuses a layer 5 of degree 32 or more, and refuses an AIR that returns q on the wrong number of points; it refuses a statement whose padding past the AIR's public inputs is not zero (a test AIR with 13 public inputs under the spend circuit id; slot 13 alone, slot 15 alone, all three slots), and the statement with zero padding proves and verifies.
   - `merkle_known_answers.rs` (4): SHA-256 held to published known answers (the three messages of FIPS 180-2 Appendix B and the empty message); then the trace, quotient and FRI trees of a real proof, rebuilt from raw SHA-256 and §4 alone (every salt, leaf, node and cap; the offsets of §7 written as numbers; nothing from `merkle.rs`), equal the header's six caps and every opened salt, row, sibling and path. Each tree test carries positive controls (node tag 0x00, the salt after the values, tree id 0, hi before lo, a salt in a FRI leaf), which give other caps.
   - `verifier_checks.rs` (4): each check of the verifier on an input that only it can refuse: the terminal check (`Error::Terminal`), the AIR identity inside `finalize` and `verify_proof` with four valid receipts (`Error::Phase2Mismatch`), the circuit check of `finalize` (`Error::PublicInputs`), and a FRI sibling sent as a non-canonical encoding of its honest value (`Error::NonCanonical`).
   - `decoders.rs` (5): every decoded position of the wire (both trace-tree rows with their mask felts, the chunk values and the four FRI siblings of every query, the 70 OOD values, the 32 final coefficients) refuses a non-canonical limb at its offset and accepts p - 1.
   - `randomness.rs` (7): the trace, quotient and FRI commitments and the chunk values at z, recomputed from the witness rows and a replay of the documented draws, are the proof's; perturbing only the mask-row draws moves the trace cap, and perturbing only the randomizer draws moves the quotient cap and the chunk values at z and nothing drawn before them; no caller can supply a mask row; an AIR that leaves 149 mask rows is refused.
   - `tamper.rs` (8): every byte of the proof, flipped one at a time in a release build, is refused by the check that owns it, and, on one flip per query, the other three fragments still accept.
   - `transcript_order.rs` (2), `merkle_caps.rs` (3: caps are the level 5 below the root, every path reaches its cap node, the salts are the documented derivation from a fresh seed), `wire.rs` (4: V1's count, the tiling of fragments and chunks, V9), `ntt.rs` (5).

   A debug build runs the same 66 (fix-r2 log 3a). This crate alone with default features runs 19 (fix-r2 log 31).
2. Red before green. Round 0: option B (log 10), the prover (log 12: the body cut, 7 of 8 round-trip tests red), the workspace membership (log 40). Repair: `verifier_checks.rs` did not compile before the fault path existed (fix-r1 log 10); `randomness.rs` was red, 5 of 6 tests, while the mask rows came from the caller (fix-r1 log 11); the layer-5 test did not compile before its fault existed (resume log 20); the calculator's new count test was red on the sentence that said two (resume log 10). Then 23 mutations, each applied to the final tree, run against the whole crate and reverted with a byte comparison (resume `mutations-final/`, one log per mutation and `summary.jsonl`; a mutation whose build crashed rustc with 0xc0000005 was re-run with `-j 4`, and both logs are kept). All 23 are killed, and in every one of them the honest proofs of `round_trip.rs` still verify, so only the named tests see the defect:
   - `M-B01`, the FRI terminal check made dead code: `the_terminal_check_refuses_a_final_polynomial_that_disagrees_with_the_last_fold`.
   - `M-F2`, `finalize` without the AIR identity: `finalize_and_verify_proof_refuse_valid_receipts_when_the_air_identity_fails_at_z`.
   - `M-B02`, `finalize` without its circuit check: `finalize_refuses_a_statement_of_the_other_circuit_even_with_valid_receipts`.
   - `M-B04a` and `M-B04b`, decoders that reduce instead of refusing (audit F28): the `decoders.rs` tests of the positions each decoder reads, and for F_p^3 values the fragment test with a non-canonical FRI sibling.
   - `M-B14`, `M-B14b` and `M-B14c`, chunk randomizers set to zero, t_1 kept alone, or the top coefficient of every t_i dropped, with the same draws: the quotient and FRI recomputations and the randomizer perturbation test.
   - `M-B13`, mask rows kept at zero with the same draws: the trace, quotient and FRI recomputations and the mask-row perturbation test. `M-B13b`, mask rows drawn after R: the three recomputations. `M-B13c`, the 150-row bound removed: `an_air_that_leaves_fewer_than_150_mask_rows_is_refused`.
   - `M-M2`, beta_0 taken from the head of the DEEP draw in prover and verifier alike: the skeleton's `the_deep_draw_is_split_in_the_documented_order` and the transcript replay `the_verifier_replays_the_documented_order`. Revision 3 said the replay alone caught it; that run covered two test files only.
   - `M-B11`, one tree id for every FRI layer: the FRI recomputation.
   - `M-B21`, the composition degree check off by one: `the_prover_bounds_the_composition_degree_at_exactly_7681`. `M-M6`, that check removed: the same test and `the_prover_refuses_a_witness_that_breaks_the_air`.
   - `M-B22`, the layer-5 degree check removed: `the_prover_refuses_a_layer_5_of_degree_32_or_more`. `M-B23`, the length check on the AIR's q removed: `the_prover_refuses_an_air_that_returns_q_on_the_wrong_number_of_points`.
   - `M-H1` and `M-H2`, a fault that is not applied (a check of the instrument itself): the terminal test and the layer-5 test.
   - `M-M1`, the quotient Merkle check skipped: the four tamper tests of the fragments. `M-M3`, constant salts: the salt replay, the skeleton's salted-leaf test and V9. `M-M5`, a fragment that skips a query: the four tamper tests, the terminal test and the non-canonical sibling test. `M-M9`, a fixed R: the salt replay, the recomputations, both perturbation tests and V9.

   An earlier run of 22 of these on the tree before the last test edits (resume `mutations-batch1/`) gave the same verdicts.

   The gate of 2026-09-26 then found three mutants that left all 61 tests green (`v2-run/logs/v2c-wp4-gate-r1/mut/`): `N01`, node tag 0x00 in prover and verifier alike; `N03`, the salt hashed after the values in prover and verifier alike; `X5`, the prover's padding refusal removed. The same harness, with the gate's patterns character for character, ran them against the whole crate on a copy of the final tree (fix-r2 `mut-final/`, one log per mutation and `summary.jsonl`). Each is killed, and only the new tests fail: `N01`, the three tree tests of `merkle_known_answers.rs`; `N03`, its trace and quotient tests (FRI leaves carry no salt, and its FRI test stays green); `X5`, `the_prover_refuses_a_statement_whose_padding_is_not_zero`. In the same run, four more changes to the rules of §4 in `merkle.rs` are killed by the known-answer tests alone: node children swapped and hi before lo in a salted leaf, in prover and verifier alike, and the salt label changed and the salt index written big-endian, on the prover side (the verifier never derives a salt). Three partial padding checks (slot 13 skipped, slot 13 alone checked, `all` in place of `any`) are killed by the padding test alone. Written without a bound, those three checks also broke every AIR with 16 public inputs (an index past 16, or `all` over an empty slice), and 34 or 35 tests failed under each; those logs are kept too. The gate's own probe, `N21` (leaf tag 0x02), is still killed. Two earlier runs of the same mutations, on the tree before the last edits of comments, messages and one test name in the new tests (fix-r2 `mut/` and `pre-final-1/mut-final/`), gave the same verdicts.
3. `cargo clippy -- -D warnings` on the workspace with all features and all targets (fix-r2 log 32), and on the crate with default features and all targets, with `prover` alone, and with no features (fix-r2 logs 33, 34, 35).
4. `no_std`: `--no-default-features --target x86_64-unknown-none` (fix-r2 log 36), and the prover without `std` on the same target (fix-r2 log 37); `--target wasm32-unknown-unknown` with default features (fix-r2 log 38) and with `prover` (fix-r2 log 39).
5. The calculator (§13): `cargo test --locked --manifest-path tools/security-levels/Cargo.toml` 86 passed (fix-r2 log 3b), `-- --check` current (fix-r2 log 3c), clippy clean (fix-r2 log 3d). Its terms (fix-r2 log 3e, identical to gate r1's log 33 and to resume log 53) and the independent script (resume log 54, identical to round 0's log 50) give the figures of §13; no repair moved a figure.
6. A wording check of `v2/compact-v2/**`, the calculator files WP4 changed, `docs/SECURITY-LEVELS.md` and `WP4-DESIGN.md` for the house list of forbidden claims (fix-r2 log 45). Three hits remain, all on lines older than WP4 and none of them a claim: a string in `calc.rs` (line 121) that is not printed in the document, and a panic message and a slice method in `tests/design_doc_params.rs` (lines 86 and 185). The same log finds no em or en dash in that scope.

The final tree was re-run end to end after the last code edit (fix-r2 logs 30 to 3e), and the tests and the calculator once more after the last edit of this file, which no build or test reads (fix-r2 log 50). A gate re-runs 1, 3, 4 and 5 with `--locked`, from the repository root.

## 18. References

- [HK24] U. Haböck and Al Kindi, IACR ePrint 2024/1037, revision of 2025-02-20: Protocol 2 and eq. (2) (the FRI mask R), Lemma 1 (extension-field queries, Galois closure), Lemma 2 (decoupling), Theorem 4, §4.1 eq. (7) to (10), Lemma 4 and Theorem 7 (the canonical split, randomized), §5 (costs), footnote 3. https://eprint.iacr.org/2024/1037
- [Aurora] E. Ben-Sasson, A. Chiesa, M. Riabzev, N. Spooner, M. Virza, N. Ward, EUROCRYPT 2019, IACR ePrint 2018/828: the masked low-degree test that HK24 Protocol 2 reviews. https://eprint.iacr.org/2018/828
- [BCS16] E. Ben-Sasson, A. Chiesa, N. Spooner, *Interactive Oracle Proofs*, TCC 2016-B, IACR ePrint 2016/116: the compiler, salted Merkle leaves (§3.2, Lemma 3.4), Lemma 7.5. https://eprint.iacr.org/2016/116
- [GWC19] A. Gabizon, Z. Williamson, O. Ciobotaru, *PLONK*, IACR ePrint 2019/953: the telescoping split HK24 eq. (8) takes. https://eprint.iacr.org/2019/953
- [BCIKS20] E. Ben-Sasson, D. Carmon, Y. Ishai, S. Kopparty, S. Saraf, *Proximity Gaps for Reed-Solomon Codes*, IACR ePrint 2020/654. https://eprint.iacr.org/2020/654
- [Hab22] U. Haböck, *A summary on the FRI low-degree test*, IACR ePrint 2022/1216 (the batched Johnson bound the calculator uses). https://eprint.iacr.org/2022/1216
- [DEEP-FRI] E. Ben-Sasson, L. Goldberg, S. Kopparty, S. Saraf, IACR ePrint 2019/336. https://eprint.iacr.org/2019/336
- [CMS19] A. Chiesa, P. Manohar, N. Spooner, *Succinct Arguments in the Quantum Random Oracle Model*, TCC 2019, IACR ePrint 2019/834. https://eprint.iacr.org/2019/834
- [CY24] A. Chiesa, E. Yogev, *Building Cryptographic Proofs from Hash Functions*, 2024. https://snargsbook.org/
- In the repository and the v2 run: `docs/zk-simulation-argument.md` (the withdrawn v1 argument, F69), `stark/tests/next_row_openings_are_published.rs` (F69's measurement), `stark/src/compact/zk_hiding.rs` (v1 instruments), and the 2026-09-23 analysis (`zk-proof/THEORY.md`, `ATTACKS.md`, `ARCHIVE.md`, `ZK-PROOF-PLAN.md`).

## 19. Profiles V48 and V36 (WP4b; retired in revision 6), and V61 (revision 6)

§19.1 to §19.5 are the record of WP4b's two shapes over F_p^3. §19.6 is the live profile.

The value join-split (VJS) shape of SPEC-DELTA-V2-VALUE §1.2, decided by the founder on 2026-09-26 (D-V2). One circuit (id 8, air id 2) replaces C6v2 and C7v2. Its w_c is WP5's to fix: 61 here [WP5] (60 if the output zero flag sits in the kind column of the output slots; 62 to 64 in the sensitivity rows of SPEC-DELTA-V2-VALUE §2.1). q follows w_c by the calculator rule of D-V2, the smallest q whose quantum line under Johnson BCIKS20 reaches 64: 48 for w_c 60 to 63, 49 for 64 to 68 (`params::v48_queries`). The fragments follow q, at most 6 queries each (`params::v48_fragments`): 8 × 6 at q = 48; 9 at q = 49, the last with one query (the test-only shape of `params::tests` at w_c = 64 proves and verifies that case). Profile V36 (§19.5) is its fallback (founder decision D-V19, 2026-09-27): the same AIR and statements with q = 36. Every number below is pinned in the crate (`params.rs`, `layout.rs`, `zk.rs`, `envelope.rs`, `test_air.rs`) and written again as a literal in `tests/each_shape/mod.rs`, from these rules and not from the crate.

### 19.1 Parameters

| Symbol | Profile R | Profile V48 | Profile V36 | Rule |
|---|---|---|---|---|
| e | 3 | 3 | 3 | shared |
| n | 1,024 | 4,096 | 4,096 | descriptor |
| blowup, \|D0\| | 32, 32,768 | 32, 131,072 | 32, 131,072 | \|D0\| = 32n |
| w_c | 31 | 61 [WP5] | 61 [WP5], V48's | descriptor |
| trace-tree width | 34 | 64 | 64 | w_c + 3 |
| b, minimum mask rows per constrained column | 150 | 198 | 150 | 4q + 6 |
| witness rows, at most | 874 | 3,898 | 3,946 | n - b |
| k | 8 | 8 | 8 | shared [WP5] |
| h_p | 73 | 97 | 73 | 2q + 1 |
| m | 951 | 3,999 | 4,023 | n - h_p |
| composition degree bound | 7,681 | 32,089 | 32,257 | (k - 1)m + n |
| C, composition coefficients drawn | 64 | 256 [E] | 256 [E] | descriptor |
| DEEP coefficients drawn, L | 40, 40 | 70, 70 | 70, 70 | w_c + k + 1 |
| OOD values | 70 | 130 | 130 | 2w_c + k |
| q, g | 36, 16 | 48, 16 | 36, 16 | descriptor (V48: the rule of D-V2; V36: fixed by D-V19), shared |
| FRI | 5 folds, final polynomial of 32 on 1,024 points | 5 folds, final polynomial of 128 on 4,096 points | as V48 | n/32 on \|D0\|/32 |
| fragments | 4 × 9 | 8 × 6 | 6 × 6 | descriptor |
| public inputs | 16 felts | 40 felts (index 37 V_min, 38 the tree index g, 39 the era; no padding, SPEC-DELTA-V2-VALUE §1.2 and §5.1 as of its ninth round) | 40 felts, as V48 | descriptor |
| circuit ids, air id, header shape field | 6 and 7, 1, 1 | 8, 2, 2 | 8, 3, 3 | |
| leaf salt | 32 bytes | 32 bytes (the 64-byte option D-V3 is rejected at launch) | 32 bytes | shared |
| output records in the buffer | none | 2 × 1,344 bytes | 2 × 1,344 bytes | descriptor |

### 19.2 Wire format and envelope (w_c = 61)

- **Header, 12,384 bytes.** Magic 0, version 4, shape 6 (= 2), statement salt 8, trace cap 40, quotient cap 1,064, the 130 OOD values 2,088, the FRI caps 5,208, 6,232, 7,256 and 8,280, the final polynomial 9,304 (128 × 24 bytes), the nonce 12,376.
- **One query, 3,360 bytes.** Row at x_j 0 (64 felts, 512 bytes), row at -x_j 512, trace salt 1,024, trace path 1,056 (11 siblings), chunks at x_j 1,408, chunks at -x_j 1,600, quotient salt 1,792, quotient path 1,824 (11 siblings), then per committed FRI layer the sibling and its path: 2,176 and 2,200 (10), 2,520 and 2,544 (9), 2,832 and 2,856 (8), 3,112 and 3,136 (7).
- **Proof, 173,664 bytes** = 12,384 + 48 × 3,360 [M: every V48 proof the tests make has that length, `tests/round_trip.rs`]. A fragment of 6 queries covers 20,160 bytes.
- **Merkle trees.** Trace and quotient: 2^16 pair leaves, depth 16, 11 siblings per path. FRI layers 1 to 4: 32,768, 16,384, 8,192 and 4,096 pair leaves, depths 15 to 12, 10 to 7 siblings. Bytes hashed per leaf: trace 2 + 32 + 1,024 = 1,058, quotient 418, FRI 50. The leaf format of §4 is unchanged; `tests/merkle_known_answers.rs` rebuilds every tree of a V48 proof from raw SHA-256 with these numbers.
- **Envelope.** The payload is the proof, then the two records: 176,352 bytes in 46 chunks of 3,840 (the last 3,552 bytes; the proof alone also takes 46). The buffer account is 176,416 bytes, records at offsets 173,728 and 175,072. A per-flow buffer's transient rent [D, the rent model of §10]: (128 + 176,416) × 6,960 = 1,228,746,240 lamports, plus 8 receipts × (128 + 80) × 6,960 = 11,581,440 lamports, 1,240,327,680 lamports in all, as SPEC-DELTA-V2-VALUE §2.2 states (1.2403 SOL). Leased buffers: §10.1.
- **Stack sizes [M, `tests/shapes.rs`], for WP6.** `verify::Challenges` holds the 256 alphas: 8,384 bytes for V48 (2,960 for R). An SBF verifier should not keep it on one stack frame as is.

### 19.3 Hiding counts (§12.3 at q = 48, w_c = 61)

n_D = 96. Each constrained column needs b >= 2(3 · 1 + 96) = 198 mask rows: the Galois closure of {z, z·g} ∪ {±x_j} ∪ {±g·x_j} has at most 6 + 4q = 198 points, none in H (g has order 4,096, and g^3 != 1, the step of Theorem H's proof). h_p = 97 = n_F + n_D (margin 0 at the minimum): the chunk randomizers carry 7 × 97 × 3 = 2,037 base dimensions for 2,037 free chunk dimensions. R: 3 × 4,096 = 12,288 dimensions, opened at 96 points (288). Salted leaves: 131,072. The IOP view: 61 × 102 + 288 + 3 × 8 × 97 + 3 × (48 × 4 + 128) = 9,798 base dimensions (`tests/wire.rs` counts every byte of a V48 proof to that number). The random-oracle residual of §12.5 with N_u <= 2^17 unopened salted leaves is about 2^-128 at q_H = 2^64, from the q_H^2 term, as for profile R [D]. Conditions A4a to A4d of Theorem H are the AIR's: WP5 and WP7 re-derive them on the real VJS layout (SPEC-DELTA-V2-VALUE §5.4, §12.6). The V48 test AIR meets them by construction: 198 unread mask rows, offsets 0 and 1, composition degree 28,863 < 32,089.

### 19.4 Soundness (calculator only)

From `tools/security-levels` (`cargo run -- --terms`, log `v2-run/logs/v2c-wp4b/34-calc-terms.log`, 2026-09-27), truncated to two decimals, union bound over every term, classical figures in the random-oracle model. The shape: n = 4,096, w = 64 committed columns (61 constrained, plus R's 3), k = 8, rate 1/32, |D0| = 131,072, q = 48, g = 16, e = 3, 5 folds to a final polynomial of 128 coefficients on 4,096 points, L = 70, C <= 256 [E].

- **Johnson, BCIKS20 (theorem, the headline):** 128.03 (m = 5) as an IOP figure; with the SHA-256 cap of the random-oracle model the classical figure is 128.00, since here the cap binds (for profile R it does not, §13). **Quantum line (CMS19: half, capped at 256/3):** 64.01.
- **Johnson, BCHKS25 (theorem, 2025, informational):** 134.59 (m = 29) as an IOP figure, 128.00 with the SHA-256 cap; quantum 67.29.
- **Unique decoding (theorem):** 61.86; quantum 30.93.
- **Conjectured (repository formula; strong forms of the proximity-gaps conjecture it assumes had counterexamples published in 2025):** 172.60 as an IOP figure, 128.00 with the SHA-256 cap; quantum 85.33.
- **Johnson BCIKS20 terms:** ALI 179.04, DEEP point 171.87, FRI batching 128.75, FRI folds (5 rounds) 165.71, FRI queries plus grinding 129.38. The batching and query terms bind together.

These are the figures of SPEC-DELTA-V2-VALUE §2.1 (log synthesis-11, a byte-identical copy of this calculator), recomputed by the worktree's calculator. `tools/security-levels/tests/v2_format.rs` holds the calculator's profile V48 to the crate's pins and recomputes q with the calculator: 48 is the smallest q whose quantum line reaches 64 at w_c = 61, and one query less does not reach it. Three inputs stay [E] until the VJS AIR exists: w_c = 61, k = 8 and C <= 256; the calculator is re-run on the real AIR at the end of WP5. Profiles V48 and V36 are not in `docs/SECURITY-LEVELS.md` until then (`--check` stays current); `--terms` prints both (§19.5 for V36).

### 19.5 Profile V36, the fallback of founder decision D-V19

**Why it is pinned.** Founder decision D-V19 (2026-09-27, SPEC-DELTA-V2-VALUE §0 item 19, §1.2, §8): the relayer stays on the free RPC key, the WP10 gate asks a payment median of at most 5 s and a deposit median of at most 1 s, and V36 is used only if that gate fails with V48 and the five free levers. WP4b pins it as a tested shape so that the fallback needs no new construction; WP10 measures it only if V48 fails the gate.

**What it is.** The V48 descriptor with q = 36 (`params::V36_QUERIES`) and the fragments that follow it at 6 queries each: 6 × 6. The AIR, the statements (circuit 8, 40 felts), n, w_c, k, C, the records, the header and the query layout are V48's (`tests/shapes.rs`, `profile_v36_is_the_v48_air_with_36_queries`). Every AIR laid out for V48 fits V36 unchanged: V36 needs b >= 150 mask rows against V48's 198, so it allows 3,946 witness rows against 3,898, and its composition degree bound is 32,257 against 32,089. Its air id is 3, not V48's 2: the transcript's parameters, the query count among them, are fixed per (version, air_id) and absorbed nowhere else (`p01-transcript-v2`, `Params`), so two shapes that shared an air id would seed their transcripts from the same statement digest. Its header shape field is 3.

**Wire format and envelope (w_c = 61).**
- Header: 12,384 bytes, V48's offsets (§19.2). One query: 3,360 bytes, V48's layout.
- **Proof, 133,344 bytes** = 12,384 + 36 × 3,360 [M: every V36 proof the tests make has that length, `tests/round_trip.rs`]. A fragment of 6 queries covers 20,160 bytes.
- Merkle trees and leaves: V48's (§19.2); `tests/merkle_known_answers.rs` rebuilds every tree of a V36 proof from raw SHA-256.
- Envelope: the payload is the proof, then the two records: 136,032 bytes in 36 chunks (the last 1,632 bytes). The buffer account is 136,096 bytes, records at offsets 133,408 and 134,752. A flow takes 36 chunks, 6 fragments and the pool transaction: 43 transactions, against V48's 55, as SPEC-DELTA-V2-VALUE §0 item 4 states. A per-flow buffer's transient rent [D, the rent model of §10, `v2-run/logs/v2c-wp4b/16-derived-v36.log`]: (128 + 136,096) × 6,960 = 948,119,040 lamports, plus 6 receipts × (128 + 80) × 6,960 = 8,686,080 lamports, 956,805,120 lamports in all.
- Stack [M, `tests/shapes.rs`]: `verify::Challenges` is 8,288 bytes.

**Hiding counts (§12.3 at q = 36, w_c = 61).** n_D = 72; b >= 2(3 · 1 + 72) = 150 mask rows per constrained column; h_p = 73 = n_F + n_D: the chunk randomizers carry 7 × 73 × 3 = 1,533 base dimensions for 1,533 free chunk dimensions (profile R's counts, at n = 4,096). R: 12,288 dimensions, opened at 72 points (216). Salted leaves: 131,072. The IOP view: 61 × 78 + 216 + 3 × 8 × 73 + 3 × (36 × 4 + 128) = 7,542 base dimensions (`tests/wire.rs` counts every byte of a V36 proof to that number). The random-oracle residual of §12.5 is V48's: N_u <= 2^17 unopened salted leaves [D]. The test AIR at V36: 150 unread mask rows, composition degree 28,815 < 32,257.

**Soundness (calculator only).** From `tools/security-levels` (`cargo run -- --terms`, log `v2-run/logs/v2c-wp4b/38-calc-terms.log`, 2026-09-27), truncated to two decimals, union bound over every term, classical figures in the random-oracle model; the shape is §19.4's with q = 36.

- **Johnson, BCIKS20 (theorem, the headline):** 105.20 (m = 38). **Quantum line (CMS19):** 52.60.
- **Johnson, BCHKS25 (theorem, 2025, informational):** 105.94 (m = 798); quantum 52.97.
- **Unique decoding (theorem):** 50.39; quantum 25.19.
- **Conjectured (repository formula; strong forms of the proximity-gaps conjecture it assumes had counterexamples published in 2025):** 172.60 as an IOP figure, 128.00 with the SHA-256 cap; quantum 85.33.
- **Johnson BCIKS20 terms:** ALI 176.23, DEEP point 169.06, FRI batching 109.09, FRI folds (5 rounds) 162.91, FRI queries plus grinding 105.30. The query term binds; the batching term is 3.79 above it [D].

These are the figures of SPEC-DELTA-V2-VALUE §2.1, row V36 (logs synthesis-11 and synthesis-34), recomputed by the worktree's calculator. The quantum line of 52.60 is below the target of 64 that fixes V48's q; SPEC-DELTA-V2-VALUE §1.2 and §11 item 7 state what that level means for a hidden-value pool, which is why V36 is a fallback of the latency gate only. `tools/security-levels/tests/v2_format.rs` holds the calculator's profile V36 to the crate's pins, checks that everything but q is V48's, and checks that its quantum line is below that target.

### 19.6 Profile V61 (revision 6, lane ext4)

**Why.** The frontier run's calculation (`FRONTIER.md`) found that over F_p^3 the field terms of the Johnson regime cap the quantum line near 66 bits whatever q is. Over F_p^4 they move above the query term, and q = 61 with g = 20 reaches the SHA-256 ceiling: 128.00 classical with the cap, 85.33 quantum (§13). Blowup, n, w_c, k and the AIR stay; only the extension field, the shape constants, the hiding counts and what follows from them move.

**Parameters, wire format, counts, soundness.** §2, §7, §12.3 and §13. The descriptor is `ProfileV61` (`params.rs`); `tests/each_shape/mod.rs` writes every number again as a literal.

**The AIR.** The VJS AIR of `v2/vjs` with its constraints unchanged. Against master 5d2ef286, `v2/vjs/src/constraints.rs` changes only in its degree comment, the name of the extension-field type (the alias `Ext` in place of `Ext3`) and one `inline(never)` attribute compiled on SBF only; the checked-in SMT problems of `v2/vjs/smt/` do not change (log `D:/Protocol-01-runs/frontier-2026-11-03/logs/ext4/29-constraints-diff.log`); and the SMT problems that `vjs_emit` writes from master and from this tree are byte-identical, 1,228 files (log `29-smt-base-vs-after.log` beside it; `v2/vjs/tests/template_source.rs` holds the template source to its bytes). `WITNESS_ROWS` is 3,844 = 4,096 - 252, so the idle slots shrink; nothing else in the layout moves.

**Envelope.** The payload is the proof, then the two records: 232,832 bytes in 61 chunks of 3,840 (the last 2,432 bytes). The buffer account is 232,896 bytes, records at offsets 230,208 and 231,552 (`envelope.rs`). A per-flow buffer's transient rent [D, the rent model of §10]: (128 + 232,896) × 6,960 = 1,621,847,040 lamports. Its receipts: 16 fragment receipts of 80 bytes and 4 part receipts of 112 bytes (the 80-byte receipt and the part's F_p^4 value), 16 × (128 + 80) × 6,960 + 4 × (128 + 112) × 6,960 = 29,844,480 lamports [D], which the value pool's litesvm suite measures (`vp_expire_lease` moves the 0.01 SOL bond plus 29,844,480 lamports, log `27b-measure-value_pool.txt`). V48 for comparison: 1,228,746,240 and 16,425,600 [D].

**Phase 2.** Four `verify_phase2_part` transactions beside the fragments, in the same stage: part 0 the transition constraints over Z_T, parts 1 to 3 the event rows 0 to 15, 16 to 31 and 32 to 47 (`v2/vjs/src/air.rs`, `PHASE2_EVENT_BOUNDS`). The pool transaction's finalize checks that the four part values sum to q(z) recombined from the chunks, as for V48's three. Compute units per part: §11.1.

**Transactions per flow.** Tx A, 61 chunks, 16 fragments, 4 parts, the stage write and the pool transaction: 84, against V48's 60 (`programs/zk_shielded/tests/value_pool.rs`, log `27b-measure-value_pool.txt`). The slot-stages after the proof are still three: upload, fragments and parts, pool transaction. Since D12 (§19.7) one aggregation transaction follows the fragments and parts: 85 transactions and four slot-stages (log `D:/Protocol-01-runs/frontier-2026-11-03/logs/ext4-2/s2-measure-value_pool.txt`).

**The pool transaction (before D12).** It named the 20 receipts. Its compute stays small (282,132 to 293,281 CU over the value pool suite's flows in litesvm, log `27b-measure-value_pool.txt`; V48 measured 238,630 live, `docs/CLAIMS-v2.md` W92), but its size does not fit every path any more: a payment through the pool's lookup table is 1,138 to 1,172 bytes as a v0 transaction with pool-core's accounts, while as a legacy transaction it is over the packet (1,441 bytes in the value pool suite, 1,505 to 1,539 with pool-core's accounts); a claim, which adds the Ed25519 instruction, is 1,285 bytes as v0 and 1,621 as legacy, both over the 1,232-byte packet (`value_pool.rs` claims, log `27b-value_pool.log`; the account counts of `packages/pool-core` in `D:/Protocol-01-runs/frontier-2026-11-03/logs/ext4/23-pooltx-size.log`). V48's 11 receipts fit every path. The founder chose an aggregation transaction (decision D12, 2026-11-04): §19.7.

**Stack.** `verify::Challenges` is 11,144 bytes for V61 [M, `tests/shapes.rs`]; the verifier's heap scratch (challenges, OOD frame, final polynomial) 19,400 bytes [D].

### 19.7 The aggregate receipt (founder decision D12, 2026-11-04; lane ext4-2)

The pool transaction names one aggregate receipt instead of the 20 receipts, so that a claim fits the 1,232-byte packet again. This crate's `verify::finalize` (§9) is unchanged: the verifier program splits its receipt checks between a new instruction and its finalize, as below. Code: `programs/p01_stark_verifier_v2/src/lib.rs` (`aggregate_receipts`, `collect_receipts`, `read_aggregate`, `finalize`, `check_phase2`, `check_flow_accounts`).

**The aggregation.** `aggregate_receipts`, one transaction after the 16 fragments and 4 parts, signed by the buffer authority (per-flow) or the live lessee (leased), the same signers a part takes. It reads the buffer and, for a protocol-owned buffer, the lease record, as finalize does, and refuses after the lease's expiry slot. It reads each of the 20 receipts exactly as finalize read them: receipt f at index f of the accounts, owned by the verifier, of its size and its kind's discriminator, naming this buffer and index f, at the address its seeds give (with the lease's nonce for a leased buffer), and verified (state 1). Every receipt must hold the same transcript state T. It sums the four part values (each a canonical F_p^4 element). It writes the aggregate at its address, then closes the 20 receipts to its signer, who paid their rent (the authority in tx A, the lessee at `lease`), in the same instruction. The aggregate is created before the receipts close because a lamport move before the account-creation CPI leaves the closed receipts out of the CPI's account sync, and the runtime refuses the instruction as unbalanced.

**Layout.** 105 bytes: discriminator (0; `P1V2AGG\0` per-flow, `P1V2LAG\0` leased), buffer (8), bump (40), transcript state T (41), the parts' sum (73, 32 bytes, an F_p^4 element). Addresses: per-flow [`p01v2-agg`, buffer], leased [`p01v2-lagg`, buffer, u64le(nonce)]. 105 is neither receipt size (80, 112), so a close path tells an aggregate from a receipt by its size and then checks it fully.

**Finalize.** It reads the aggregate (owner, size, kind discriminator, buffer field, address from its stored bump and the kind's seeds, a canonical sum) and replays the statement as before (§9 step 1). It then requires T to equal the replay's final state (§9 step 2) and the sum to equal q(z) recombined from the chunks (§9 step 3). It closes the aggregate with the buffer (per-flow) or with the lease release (leased).

**Why it checks what the 20 receipts checked.** Finalize used the receipts in two ways only: every receipt's state had to equal the one replay final state, and the parts entered only through their sum. The aggregation checks every receipt's address, kind, buffer, index and state exactly as finalize did, and their common state; finalize checks that common state against the replay and the sum against q(z). A receipt cannot change between the two transactions, because the aggregation closes the 20 receipts in the instruction that writes the aggregate. An aggregate cannot be planted: it is created only by the aggregation, at an address the verifier derives, and finalize checks its owner, size, discriminator, buffer and address. An aggregate of another buffer or of another lease is at another address. A stale one cannot outlive its flow: every path that ends a flow (finalize, `expire_lease`, `release_lease`, `close_per_flow`) closes it, and once the receipts are closed none of those paths can end the flow without it.

**Close paths.** `expire_lease`, `release_lease` and `close_per_flow` take either the 20 receipts (before the aggregation) or the aggregate (after it); a flow never holds both. Either way every account is checked before anything moves.

**Measured** [M, litesvm, log `D:/Protocol-01-runs/frontier-2026-11-03/logs/ext4-2/s2-measure-*.txt`]: the aggregation 24,084 CU per-flow and 32,620 CU at worst leased, against the margin cap 958,801; 1,073 and 1,106 bytes as legacy transactions with the compute-budget instruction (937 and 970 bytes without it, pool-core's builder). The pool transaction 252,526 CU (282,132 before) and 814 bytes as a legacy payment (1,441 before). A claim 658 bytes as v0 through the lookup table (1,285 before) and 994 bytes as legacy (1,621 before). The aggregate's rent, (128 + 105) × 6,960 = 1,621,680 lamports [D], is held from the aggregation to the pool transaction in place of the receipts' 29,844,480.

**Proving time.** Measured [M] on 2026-11-04 on one machine, at low priority on the allowed cores while other work ran (the CPU load sampled before each round went from 0 to 31 %), before and after alternated round by round. Before is master 5d2ef286 (V48, F_p^3, 16 grinding bits), after is this tree (V61, F_p^4, 20 grinding bits); grinding is inside every figure. Native (`v2/vjs/examples/vjs_timing.rs`, release build, one thread per proof, 15 scenarios, 5 rounds): the median of the round medians over all scenarios is 3,427 ms before and 4,684 ms after, a ratio of 1.37; over the three quieter rounds 3,529 and 4,684 (1.33); the payment alone 3,454 and 4,364 (1.26). wasm32 (the shipped blobs in Node 26.7, the payment witness, 6 rounds of 5 proofs): pooled median 6,114 ms before and 7,932 ms after over 30 proofs each (1.30); over the three quieter rounds 5,940 and 7,534 (1.27). Single proofs reached 70 s under load, so the medians are the figures to read, not the extremes (log `D:/Protocol-01-runs/frontier-2026-11-03/logs/ext4/29-timing-summary.log` and the round logs beside it). The wasm blob is 373,675 bytes against 330,486.

## 20. What WP4b ran (2026-09-27)

WP4b ran on 2026-09-27 in the worktree of branch `v2-dev` (HEAD `aced7834`), with `CARGO_TARGET_DIR` outside the repository, `cargo -j 8` and rustc 1.98.1, over three sessions: the initial run (logs `v2-run/logs/v2c-wp4b/`, numbered), stopped at 06:55 when the PC was shut down, before its gate; the afternoon resume (`v2c-wp4b/resume/`), cut at about 15:53 by an account usage limit while mutation run 3 ran; and the evening resume (`v2c-wp4b/resume2/`, and `resume/mut3/` for the end of mutation run 3). Each resume began by holding the worktree to the last recorded sha256 of every file WP4b touches (`resume/00-tree-sha256-at-resume.txt`; `resume2/00-state-at-resume2.txt`, where the one file that differs from the mutation copies is this one, edited at 15:41:56). No mutation ever ran in the worktree: each mutant was applied to a byte-identical copy in the run's scratchpad and restored with a sha256 check. The lane commits nothing; the gate does.

**The design text moved while WP4b ran.** The lane started from the SPEC-DELTA-V2-VALUE of 03:49 (archive r4d), which rejected profile V36. The version of 05:01 recorded founder decision D-V19, which keeps V36 as the tested fallback of the WP10 latency gate, and WP4b pinned it (§19.5; red log 14, green log 15); the version of 05:42 left WP4b's sections as they were (`spec-delta/05-spec-delta-versions.txt`). The frozen ninth-round copy (06:15, `value-design/frozen-r4g/`) gave public-input indices 38 and 39 a meaning, the tree index g and the era (§19.1), so the VJS-shaped test AIR now fills all 40 slots, and the padding rule keeps its tests on the shape's other test circuit (36 public inputs) and on the probe AIR of `tests/round_trip.rs` (`resume/07-spec-delta-frozen-r4g-vs-0542.txt`; red `resume/10`, green `resume/11`). The tenth round (the live copy of 15:46) changes wallet rules only: WP4b's sections 1.1, 1.2, 2, 2.1, 2.2, 6.9 and 13, and 12.4, are identical to the frozen copy, and in §4.3 the byte layout of an output record (16 + 1,088 + 32 + 208 = 1,344 bytes) is unchanged (`resume2/01-spec-delta-live-vs-frozen-r4g.txt`).

1. **Tests on the final tree** (`resume2/`, logs 30 to 3i, in target directories created for this run; the code has not changed since 15:39, a clippy fix in `tests/shapes.rs`):
   - `cargo test --manifest-path v2/Cargo.toml --workspace --release --all-features --locked`: 356 passed, 0 failed, in 44 test units (log 30), of which 226 in this crate: `round_trip.rs` 34, `skeleton.rs` 32, `lease.rs` 24, `randomness.rs` 21, `shapes.rs` 19, `tamper.rs` 18, `decoders.rs` 15, `verifier_checks.rs` 12, `wire.rs` 12, `ntt.rs` 11, `merkle_known_answers.rs` 10, `merkle_caps.rs` 9, `transcript_order.rs` 6, `profile_r_bytes.rs` 1, and the 2 unit tests of `params.rs`. This crate with default features runs 96 (log 31).
   - The debug build with all features ran three times in the battery: once all 226 passed (log 3h); in the other two runs, three binaries (log 32) and one binary (log 3i) exited with 0xC0000005 and no test failed. It passed again, all 226, in logs 63 and 64. Item 4 treats the crash.
   - Every WP4 test that depends on the shape is a generic body that runs once per pinned shape (`tests/each_shape/mod.rs`: `shape_tests!` makes `name::profile_r`, `name::profile_v48` and `name::profile_v36`), against the numbers of this spec written as literals, never computed by the crate. The Merkle known answers rebuild every tree of a V48 and of a V36 proof from raw SHA-256 with the unchanged leaf format.
   - New test files: `shapes.rs` (each shape's descriptor and derived constants against the spec, its storage lengths, its own header shape field and air id, a proof of one shape refused as a proof of another, the statement digest with the shape's air id and every limb, the q rule against its table, V48 and V36 against the rows of SPEC-DELTA-V2-VALUE §2.1, V36 as the V48 AIR with 36 queries, the verifier state per shape, and the VJS-shaped test AIR filling all 40 slots); `lease.rs` (§10.1: each rule's negative test with a positive control, on every shape, and the account layouts); `profile_r_bytes.rs` (eleven honest and faulty profile-R proofs equal, as SHA-256, to the proofs the committed WP4 code made from the same witnesses and sources, log 02); and the unit tests of `params.rs` (V48 at w_c = 64: q = 49 in 9 fragments, the last with one query, proved and verified).

2. **Red before green.** Initial run: the V48 tests did not compile before profile V48 existed (log 11; green log 12); the lease tests failed 16 of 17 against a stub of `lease.rs` (log 20; green log 21); the V36 tests did not compile before profile V36 existed (log 14; green log 15); the calculator's `v2_format.rs` failed 2 of 3 before its extension (log 30), and its V48 and V36 pins did not compile before the calculator's profiles existed (logs 31 and 35; green logs 32 and 36). Afternoon resume: the forty-slot test failed on 39 against 40 (`resume/10`, 1 of the 19 tests of `shapes.rs`; green `resume/11`). The profile-R byte identity is a regression pin: its eleven SHA-256 values were printed by a scratch copy of the committed code (log 02), and the shape-generic prover has reproduced them from its earliest build (log 10) to the final tree.

3. **Mutations**: three runs of one harness (`mut.py`: exact string replacements, each pattern exactly once in its file; the whole crate in release with all features, or for a calculator mutant the calculator's `v2_format` test; one log per mutant; restore and sha256 check; a verdict counts FAILED test lines only, so neither a build failure nor a crashed binary reads as a kill).
   - Run 1 (`mut/`, copies of the tree of 05:05, profiles R and V48): 74 mutants, all killed: the 42 of WP4 ported to the generic code; S1 to S9, a profile-R constant hard-coded in generic code (which R's tests cannot see) and the q rule; L1a to L4c, every lease rule of D-V10; C1 to C4, the calculator's V48 pins.
   - Run 2 (`mut2/`, copies of 05:46, after V36): the same 74, plus T1 to T7, a V48 constant used for every n = 4,096 shape (which only V36's tests can see), and C5 and C6, the calculator's V36 pins: 83, all killed.
   - Run 3 (`resume/mut3/`, copies of the final code tree at 15:41): the 83, plus P1, the VJS-shaped test AIR back to 39 slots: 84. Its initial pass (15:42 to 15:53) recorded 54 kills. The other 30 never ran: cargo exited with 0xC0000142 (STATUS_DLL_INIT_FAILED) before any compiler or test line, all in the minute of the cut; their logs are kept as `*.cut-0xC0000142.log`. The initial pass's calculator baselines had also read stale test binaries: the copies keep the worktree's modification times, and cargo, which keys a package's artifacts to paths relative to it, took run 2's binaries, built with its last calculator mutant, for fresh (`rebaseline_calc.sh`); each stale baseline failed exactly as that mutant would (C5, C6 and C4 on the three copies). At the evening resume (`finish.py`) each copy was held to its sha256 (139 files), the crate baselines were re-run (226 passed on each copy), the calculator's artifacts were cleaned and its baselines re-run (6 passed on each copy), and the 30 mutants ran with the same harness: all killed. Three kills of the initial pass (L1a, L1b, L1c) had run in the minute of the cut: their lease tests failed on every shape, and then the later test binaries of the same run did not start (0xC0000142); they were run again for complete logs (`rerun_partial.py`) and killed again by the same tests. Run 3: 84 of 84 killed (`resume/mut3/consolidated.txt`, which lists the 33 superseded rows of the initial pass and why), every restore sha256-identical, and each copy identical to its record at the end.
   - Which tests see the WP4b mutants (run 3). S1, S2 and S4 (profile R's trace generator in the verifier or the prover, R's shape field in the header) fail V48's and V36's tests and none of R's, the honest V48 and V36 round trips included; T1, T2, T3, T6 and T7 fail V36's and none of V48's or R's. S3 and T4 (another shape's air id in the digest): `the_statement_digest_takes_the_shape_air_id_and_every_limb`. S5 (the mask read at R's column): the option-B and mask-column tests of `skeleton.rs` on V48 and V36. S6 (R's fragment boundaries): the fragment tamper tests, the terminal test and the non-canonical-sibling test on V48 and V36. S7 and S8 (the ragged last fragment not clamped, the q rule without its 49 branch): the q = 49 tests of `params.rs`, and for S8 the q rule of `shapes.rs`. S9 (`verify_proof` skips the last fragment): `verify_proof_runs_every_fragment_to_the_last_query` on every shape. T5 (V36's verifier takes V48's fragment count): `phase_2_refuses_another_statement` on V36 and the q = 49 proof. L1a to L4c: the lease test of the rule each one breaks, on every shape (L3a and L3b: `rule_3_a_lease_without_its_bond_or_longer_than_the_maximum_is_refused`). P1: `the_vjs_shaped_test_air_fills_all_forty_public_input_slots`. C1 to C6: the calculator's `profile_v48_is_the_compact_v2_format`, `profile_v36_is_the_compact_v2_format` and `the_v48_query_count_is_the_calculator_rule_at_the_pinned_columns`. Since the forty-slot change, the three padding checks written without a bound (R-X5b to R-X5d) break every AIR that uses all of its slots, on every shape (98 to 101 tests fail under each); their bounded forms (R-X5e to R-X5g) are killed by the padding test alone, on every shape.

4. **The debug-build crash: not closed.** The debug build with all features, the command of item 1, sometimes ends with a test binary exiting 0xC0000005 (STATUS_ACCESS_VIOLATION), with no Rust message and no failed test. The day's 25 whole runs of the three-shape tree (`resume2/05-debug-suite-runs.txt`) put the crashes in two windows: nine of the ten runs from 06:06 to 06:51 (the run of 06:54 ended with 0xC0000142 as the PC was shut down), and two of the three runs from 22:19 to 22:27; the five runs from 15:11 to 15:27 and the six from 22:33 to 23:01 all passed. From 22:19 on every run used the same binary files, built once by log 32: those that crashed there and in log 3i passed in the six later runs. Over every cargo log of WP4b the crash is a debug-build one: of this crate's 15 test binaries, 21 of 397 debug runs (in 15 of 31 cargo runs) exited with 0xC0000005, and none of 3,808 release runs (258 cargo runs); the only other exit code, 0xC0000142, is the cut of 15:53 and the shutdown of 06:54. The 21 are in `wire` (8), `transcript_order` (4), `round_trip` (3), `tamper` (3), `merkle_known_answers` (2) and `randomness` (1), every one a binary that proves at n = 4,096 (`resume2/06-crash-census-final.txt`). It is not a stack overflow: a stack overflow in these tests exits 0xC00000FD with Rust's "has overflowed its stack" (`resume/04b`, forced with `RUST_MIN_STACK=65536`), and a 144 KiB thread is enough for one debug proof and its verification at V48 and V36 (80 KiB at R; `stack-probe/4i-stack-probe.log`), against the 2 MiB a test thread gets by default. The four crates forbid unsafe code (`#![forbid(unsafe_code)]`), no test or library source of theirs contains unsafe code, and their dependencies are `sha2` 0.10.9 and the RustCrypto crates it pulls in. The machine's System log holds corrected machine-check errors (WHEA-Logger: internal parity errors) on the cores with APIC ids 32, 33 and 40 on 2026-09-09, 09-23 and 09-26, and unexpected restarts on 09-14 and 09-18 (`resume/06-platform-record.txt`); those ids are logical processors 8, 9 and 10, P-cores 4 and 5 (`resume2/04-cpu-map.txt`). The crash is not shown to follow them: the whole suite passed pinned to logical processors 8 to 11, pinned to 0 to 3 (the control, as many threads), and with 8 to 11 excluded, and it passed during and after three parallel release builds and suites (`resume2/affinity/`, logs 63 and 64); all of these fell in a window in which no run crashed, so they locate nothing. What the logs support: a nondeterministic access violation, in debug builds only, of identical binaries whose own crates forbid unsafe code, clustered in time, on a machine that logs corrected processor errors. Nothing observed points at the code of this crate, and the cause is not established. No test was changed, weakened, ignored or serialized for it: the suite runs with the default test threads. The gate re-runs the debug suite, on this machine and preferably on another one.

5. `cargo clippy -- -D warnings` on the workspace with all features and all targets (log 33), and on the crate with default features and all targets, with `prover` alone, and with no features (logs 34 to 36); `no_std` builds for `x86_64-unknown-none` without and with the prover, and of the three other crates (logs 37 to 39); `wasm32-unknown-unknown` with default features, with `prover`, and for the workspace (logs 3a to 3c): all clean.

6. The calculator: `cargo test --locked --manifest-path tools/security-levels/Cargo.toml` 89 passed in 14 test units (log 3d), `-- --check` prints "docs/SECURITY-LEVELS.md is current" (log 3e), clippy clean (log 3f), and `-- --terms` (log 3g) prints the V48 and V36 blocks of the initial run's logs 34 and 38 byte for byte, the figures of §19.4 and §19.5 (V48: Johnson BCIKS20 128.03 as an IOP figure, 128.00 with the SHA-256 cap, quantum line 64.01; V36: 105.20, quantum line 52.60).

7. A wording check of every file WP4b changed or added, for the house list of forbidden claims, em or en dashes and attribution lines: none, after the last edit of this file (`resume2/53-wording-check-final.log`; log 50 flagged ordinary uses of one listed word in the draft of this section, none of them a claim, since rephrased, and logs 51 and 52 found none).

This section was written after the battery of item 1; no build or test reads this file, and the workspace tests and the calculator ran once more after its last edit (`resume2/` logs 70 to 72; logs 60 to 62 are the same commands after an earlier draft).
