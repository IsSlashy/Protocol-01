# p01-compact-v2: specification

Status: WP4 design, revision 2, 2026-09-23. Nothing here is deployed, and the crate has not been compiled yet. This file is the contract for WP5 (the AIRs), WP6 (the verifier-v2 program), WP7 (the hiding evidence) and WP9 (the clients). Any change to a byte below changes every proof.

**What revision 2 changes.** The hiding analysis of 2026-09-23 found that DESIGN-V2 and revision 1 of this spec copied v1's lift and randomizer columns. With them, v2 would inherit v1's limit: the whole view is identically distributed only outside a rank-condition event, so the defensible v1 statement is a statistical distance (2^-52.92 per certified proof), never an equality. Revision 2 adopts the construction of Haböck and Al Kindi, IACR ePrint 2024/1037 (HK24), §4.1: a randomized quotient split, a FRI mask polynomial opened only at the FRI query points, at least 150 mask rows per constrained column, no next-row openings, and salted Merkle leaves. §12 states the resulting theorem, its assumptions, the counts, the simulator and the random-oracle residual. The proof grows from 97,584 to 98,496 bytes and stays at 26 chunks.

Tags: [M] measured, with its source · [D] derived by arithmetic from [M] values · [E] estimate · [WP5] a placeholder the AIR work must confirm.

Sources: DESIGN-V2 (profile R, uniform envelope), `v2/ext3` (F_p^3), `v2/transcript/SPEC.md` (Fiat-Shamir, statement digest), `v2/poseidon2/SPEC.md` (note-tree hash), the WP0f report (SBF primitive costs), v1 `stark/src/compact.rs` and `programs/p01_stark_verifier/src/*` (what is reused), `docs/UNIFORM-MASKING-2026-09-11.md` and `docs/zk-simulation-argument.md` (v1 mask counting and its lessons), `docs/SECURITY-LEVELS.md` (every security figure), the 2026-09-23 hiding analysis in the v2 run's scratchpad (`zk-proof/THEORY.md` §4, §6, §11; `ATTACKS.md` §2, §6; `ZK-PROOF-PLAN.md` §3.5), and the papers of §18.

Notation: `H` = SHA-256. `‖` = concatenation. `p = 2^64 - 2^32 + 1`. `F_p^3 = F_p[x]/(x^3 - x - 1)`. Felts are 8-byte u64 little-endian, canonical (< p); F_p^3 elements are 24 bytes, `c0 ‖ c1 ‖ c2`, each canonical. Decoders refuse, never reduce (audit F28). `w_c` = constrained columns, `k` = quotient chunks, `h_p` = chunk-randomizer length, `m` = split stride, `b` = mask rows per constrained column, `R` = the FRI mask polynomial.

## 1. Scope

- One proof shape for C6v2 (insert: C, old_root, new_root, leaf_index) and C7v2 (spend: N, root, pool_tag, bind), per decision D6. The shape fixes every length, every count and the transcript schedule, so a proof, its upload and its verification fragments are identical in form for both circuits.
- DEEP-ALI over one batched arity-2 FRI. Every challenge is in F_p^3.
- Hiding by construction (§12). A simulator that never sees the witness outputs the whole view of the interactive proof with the identical distribution, for every witness and every challenge. The compiled proof adds a random-oracle residual of at most `q_H·N_u·2^-256 + q_H·(N_P + ν + 2)·2^-256 + q_H^2·2^-256` (§12.5). This is proven on paper here, and WP7 tests it.
- The proof has a FIXED length: **98,496 bytes** [D] (§7), 26 chunks of 3,840 bytes.
- The 36 queries are verified in **4 independent fragments** of 9 (§8). The AIR identity at the out-of-domain point is checked once, in the consuming transaction (§9).

## 2. Parameters (profile R)

| Symbol | Value | Source / status |
|---|---|---|
| e (extension degree) | 3 | D1, `v2/ext3` |
| n (trace rows) | 2^10 = 1,024 | DESIGN-V2 §2 [WP5] |
| blowup | 32 (rate 1/32) | profile R |
| \|D0\| (LDE) | 2^15 = 32,768, coset 7·<omega> | profile R |
| w_c (constrained columns) | 31 | DESIGN-V2's 31. The 2 lift columns are gone: the randomized split replaces them (§12) [WP5] |
| mask columns | 3: the base coordinates of R ∈ F_p^3[X], degree < n, every row random | HK24 Protocol 2; they replace DESIGN-V2's 3 randomizer columns |
| trace-tree width | 34 felts per row (31 + 3) | this spec |
| b (mask rows per constrained column) | at least 150 = 2(e·n_F + n_D) = 4q + 6 | HK24 eq. (10) [WP5 picks b] |
| k (quotient chunks, F_p^3 coefficients, degree < n) | 8 | calculator assumption A2 [WP5] |
| h_p (F_p^3 coefficients per chunk randomizer) | 73 = n_F + n_D = 2q + 1 | HK24 eq. (9) |
| m (split stride) | 951 = n - h_p | this spec (§6.2) |
| composition degree | < 7,681 = (k - 1)·m + n | this spec [WP5] |
| C (composition coefficients drawn) | 64 for both circuits | calculator assumption A3 |
| q (queries, drawn with replacement) | 36 | profile R, transcript SPEC §3 |
| g (grinding bits) | 16 | `GRINDING_BITS_V2` |
| Merkle cap height | 5 (32 nodes, 1,024 bytes per commitment) | DESIGN-V2 |
| leaf salt | 32 bytes in every trace and quotient leaf; none in FRI leaves | §4, §12.5 |
| FRI | arity 2, **5 folds**, 4 committed layers, final polynomial of **32 coefficients** on a final domain of 1,024 points; degree bound on layer 0 = 1,024 = n | §6, §13 |
| fragments | 4 × 9 queries | §8 |
| public inputs | 16 felts for both circuits (C6v2: 13 + 3 zeros) | §9 |

`params.rs` holds these values; `layout.rs`, `envelope.rs` and `zk.rs` pin the numbers derived from them with `const` asserts. Every committed polynomial (constrained columns, mask columns, randomized chunks) has degree < n. So FRI enforces n on layer 0, and the rate, rho+ and the LDE size are those of revision 1 (`params.rs` asserts `FRI_DEGREE_BOUND == TRACE_LEN`).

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

**Why SHA-256 and not Poseidon2 for these trees.** SHA-256 is the `sol_sha256` syscall. WP0f measured 161 CU for a node hash and 168.4 CU per path level [M]. One Poseidon2 permutation is 736 u64 multiplies (WP2) [M]. At the measured 76.9 CU per multiply, that is about 57k CU per permutation [D], before any overhead. Six Poseidon2 paths per query would not fit a transaction. Poseidon2 is the note-tree hash: the circuit uses it for the depth-22 path, and the public inputs carry its digests (`statement.rs`). It is never computed on chain.

## 5. Transcript order

The transcript is `p01_transcript_v2::StarkTranscript` seeded with the salted statement digest (transcript SPEC §1: version 2, air_id 1, circuit_id 6 or 7, deployment = the consuming program id, submitter = the key that signs the consuming transaction, the header's statement salt, and 16 public-input felts). Its parameters:

| Params field | Value |
|---|---|
| commitment_bytes | 1,024 |
| num_composition_coeffs | 64 |
| num_ood_evals | 70 = 31 (T_c(z)) + 31 (T_c(z·g)) + 8 (ĉ_j(z)) |
| num_deep_coeffs | 71 = 31 (gamma_c) + 31 (gamma'_c) + 8 (delta_j) + 1 (beta_0), under option A of Q12; 40 under option B (§6.3) |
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
6. DEEP_COEFFS: gamma_0..30, gamma'_0..30, delta_0..7, beta_0. R's coefficient is 1 and is not drawn.
7. For i = 1..4: FRI_LAYER_COMMIT (round i-1) with the cap of layer i, then FRI_FOLD (round i-1), which gives beta_i.
8. FRI_FINAL_POLY: 32 coefficients.
9. GRINDING: the nonce.
10. QUERY_POSITIONS: 36 positions in [0, 32,768), in order.

The hiding construction needs no new transcript step: the WP3 crate is unchanged, and only the counts above move.

**beta_0 comes out of the DEEP draw.** Fold 0 folds D̂, which is fixed once the two caps, the OOD values and the DEEP coefficients are fixed. No prover message sits between the DEEP coefficients and fold 0, so drawing beta_0 as one more independent element of the same challenge is equivalent to drawing it in a step of its own. v1 derives its fold-0 challenge from the same transcript state as its DEEP coefficient. The transcript API has no step for a fold without a commitment, and this lane does not own that crate. Question Q6 in §15 asks whether to add one.

The final transcript state, after QUERY_POSITIONS, binds the digest and every header byte. A fragment receipt stores it (§8, §10).

## 6. The protocol

### 6.1 The committed trace

- **Constrained columns** (31) [WP5]. Each has a set B_c of at least b = 150 rows filled from the CSPRNG. No transition or boundary constraint reads those rows, so the AIR holds whatever their values are. As a polynomial the column is then W_c + Z_{W_c}·s_c: W_c interpolates the witness rows with zeros on the mask rows, Z_{W_c} vanishes on the witness rows, and s_c is uniform on F_p[X] of degree < b. This is the row mask of v1, and it is HK24's randomizer v_H·r with Z_W in place of v_H (THEORY Lemma 1). It keeps the degree < n, where v_H·r would raise it to n + h. The constraints read rows at offsets 0 and 1 only.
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

Option A of Q12 (what `deep.rs` implements):

```
D(x) = sum_c gamma_c  (T_c(x) - T_c(z))   / (x - z)
     + sum_c gamma'_c (T_c(x) - T_c(z·g)) / (x - z·g)
     + sum_j delta_j  (ĉ_j(x) - ĉ_j(z))   / (x - z)
D̂(x) = D(x) + R(x)
```

Option B of Q12 (one two-point quotient per column, U_c the line through (z, T_c(z)) and (z·g, T_c(z·g))):

```
D(x) = sum_c gamma_c (T_c(x) - U_c(x)) / ((x - z)(x - z·g))
     + sum_j delta_j (ĉ_j(x) - ĉ_j(z)) / (x - z)
D̂(x) = D(x) + R(x)
```

c runs over the 31 constrained columns only and j over the 8 chunks. Every drawn coefficient is an independent F_p^3 element (audit F02). R enters with coefficient 1 (HK24 eq. (2)), and R(x) is read from the last three felts of the trace-tree row. The verifier checks the AIR only at z (phase 2, §9). So a query opens rows at x and -x and never at g·x: no next-row value travels. D has degree < n - 1 under either option, and R is uniform on the whole bound n, so D̂ is uniform on the polynomials that match the opened values, whatever D is. That is the decoupling of §12.4.

**FRI fold** (arity 2, `fri.rs`): with y the point of the low slot, `f'(y^2) = (f(y) + f(-y))/2 + beta·(f(y) - f(-y))/(2y)`. The verifier never inverts a field element for this: `1/x_j = h^-1·omega^(2^15 - j)` (~30 multiplies), and `1/y` for each later layer is the square of the previous one, with a sign flip when the value sits in the high slot.

### 6.4 Prover steps (`prover.rs`)

1. digest = statement digest (public inputs, deployment, submitter, fresh 32-byte statement salt).
2. Randomness from the CSPRNG: the constrained columns' mask rows (WP5's builder), R's 3 columns on all n rows, t_1..t_7, and the leaf-salt seed. About 9,300 felts and 64 bytes per proof [D].
3. The 34 trace-tree columns to coefficients (inverse NTT on H), then LDE on D0 (coset NTT, WP0d's code path).
4. Trace tree over salted pair leaves; commit the cap.
5. Draw alpha (64).
6. q from the AIR (WP5), degree < 7,681 (refuse otherwise). `randomized_split` gives 8 chunks of degree < n. LDE each chunk on D0 (3 base NTTs per chunk).
7. Quotient tree over salted pair leaves of 8 extension values; commit the cap.
8. Draw z; evaluate T_c(z), T_c(z·g) (constrained columns only) and ĉ_j(z) from the COMMITTED polynomials (v1's B1 rule); absorb the 70 values.
9. Draw the DEEP coefficients (71 under option A).
10. D̂ = D + R on D0, with batch inversion of (x - z) and (x - z·g) over the domain.
11. Fold with beta_0 into layer 1. For i = 1..4: tree and cap of layer i (unsalted leaves), draw beta_i, fold.
12. Layer 5 (1,024 points) to coefficients. Assert that coefficients 32 and above are zero (the prover-side twin of the degree bound, as v1's B1 assert). Absorb the 32 coefficients.
13. Grind 16 bits; draw the 36 positions.
14. Serialise (§7), each layer-0 leaf with its salt.
15. Drop the seed, the mask draws and the randomizers. None of them may be reused by another proof.

## 7. Wire format, byte by byte

`Proof = HEADER ‖ Q_0 ‖ Q_1 ‖ … ‖ Q_35`, where `Q_i` is query i in draw order. Length **98,496 bytes**, always. `ProofView::new` refuses any other length, and a wrong magic, version or shape.

**Header** (8,640 bytes):

| Offset | Bytes | Field |
|---|---|---|
| 0 | 4 | magic `P1V2` |
| 4 | 2 | version, u16 LE = 2 |
| 6 | 2 | shape, u16 LE = 1 (profile R, C6v2/C7v2). Not a circuit id: nothing on the wire names the circuit |
| 8 | 32 | statement salt (the statement digest's salt; not a leaf salt) |
| 40 | 1,024 | trace cap (31 constrained + 3 mask columns) |
| 1,064 | 1,024 | quotient cap |
| 2,088 | 1,680 | 70 OOD values: T_0..30(z), T_0..30(z·g), ĉ_0..7(z) |
| 3,768 | 1,024 | cap of FRI layer 1 |
| 4,792 | 1,024 | cap of FRI layer 2 |
| 5,816 | 1,024 | cap of FRI layer 3 |
| 6,840 | 1,024 | cap of FRI layer 4 |
| 7,864 | 768 | final polynomial, 32 coefficients, ascending |
| 8,632 | 8 | grinding nonce, u64 LE |

**One query** (2,496 bytes). The offsets are relative to the start of the query, and query i starts at 8,640 + 2,496·i. `j` is the pair index of §3.

| Offset | Bytes | Field |
|---|---|---|
| 0 | 272 | trace-tree row at position j (point x_j): 31 constrained felts, then R_0, R_1, R_2 |
| 272 | 272 | trace-tree row at position j + 2^14 (point -x_j) |
| 544 | 32 | trace leaf salt |
| 576 | 288 | trace path, 9 siblings |
| 864 | 192 | ĉ_0..7 at x_j |
| 1,056 | 192 | ĉ_0..7 at -x_j |
| 1,248 | 32 | quotient leaf salt |
| 1,280 | 288 | quotient path, 9 siblings |
| 1,568 | 24 | layer 1: sibling value |
| 1,592 | 256 | layer 1: path, 8 siblings |
| 1,848 | 24 | layer 2: sibling |
| 1,872 | 224 | layer 2: path, 7 |
| 2,096 | 24 | layer 3: sibling |
| 2,120 | 192 | layer 3: path, 6 |
| 2,312 | 24 | layer 4: sibling |
| 2,336 | 160 | layer 4: path, 5 |

**Sibling only.** For a committed layer the verifier has already computed one slot of the pair (the fold of the layer below). The proof carries the other slot. The leaf is rebuilt with the computed value in its slot (low if the position is below half, high otherwise), so a wrong computed value fails the Merkle check exactly as a wrong opened value would.

**Nothing is variable.** No length prefixes, no query count, no position, no deduplication of shared paths. A duplicated position (probability ~0.04 for 36 draws over 2^14 pairs [D]) is opened twice.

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

- Fragment f (0..3) owns queries 9f .. 9f + 8, the byte range `[8,640 + 22,464·f, 8,640 + 22,464·(f + 1))`.
- **Input:** the statement digest (32 bytes, salted, so it reveals neither the circuit nor the public inputs) and the whole proof (read-only).
- **Work:**
  1. Replay the whole transcript from the header (§5), including the proof of work.
  2. Precompute `sum gamma_c T_c(z)`, `sum gamma'_c T_c(z·g)` and `sum delta_j ĉ_j(z)`.
  3. For each of its 9 queries: the two salted layer-0 openings to their caps, D̂ at x_j and -x_j, fold 0, then for layers 1..4 the Merkle check of the rebuilt leaf and the fold, and finally the final polynomial at the layer-5 point equal to the folded value.
- **Output:** a receipt holding the fragment index and the transcript's final state.
- **Independence.** No fragment reads another's output, and none writes the buffer. They can run in any order, in parallel, in the same slot.
- **Completeness.** Four receipts with the same final state, plus phase 2, check everything a monolithic verifier checks. Every query is checked by exactly one fragment. The header is replayed by all of them and by phase 2.

## 9. Phase 2 (Finalize, in the consuming transaction)

1. Read the header from the buffer. Recompute the digest from the real public inputs (16 felts, padding must be zero), the real signer (`submitter`), the consuming program id (`deployment`, known to the verifier through the consumer PDA signer) and the header's statement salt.
2. Replay the transcript. All four receipts must be present and must hold this replay's final state. A receipt made under any other digest or header cannot match.
3. AIR identity: `sum_{i<8} z^(i·951) ĉ_i(z) == A::quotient_at_z(z, T(z), T(z·g), alpha, pi)` (`verify::recombine_quotient`, `air.rs`). The t_i cancel in the left-hand side, which is q(z). WP5 implements the right-hand side for C6v2 and C7v2, boundary terms included, as v1's [C2] fold. R does not enter phase 2.
4. Close the buffer and the four receipts, with all rent to the buffer authority. Return (circuit_id, digest) to the caller.

## 10. On-chain envelope and speed design

Goal (founder): the fastest shield and withdrawal that break nothing. The critical path after the proof exists is **three slot-stages**: upload, fragments, pool transaction. The hiding construction leaves this shape unchanged: the proof is 912 bytes longer and still 26 chunks, and the fragments get cheaper (§11).

| Step | Transactions | When | Why it is fast |
|---|---|---|---|
| A. Create buffer + init + create 4 receipt PDAs | 1 (legacy size: 2 signatures, ~8 accounts) | **while the prover runs** | The buffer size is fixed (98,560 bytes), so it can exist before the proof does. It uses a fresh random address, so it is never reused and never linkable. Init sits in the same transaction as the creation, so nobody can claim an empty buffer in between |
| B. WriteChunk × 26 | 26 transaction-v1 envelopes (3,840 bytes of proof each; the last one 2,496) | all at once | **Order-free:** chunk c always lands at byte 3,840·c, and a bitmap records it. Writes to one account are serialised inside a block but can all land in the same slot; 26 × a ~30k CU limit is far below the per-account block limit (12M CU when last checked). Retries are idempotent |
| C. VerifyFragment × 4 | 4 legacy transactions | the slot after B | The buffer is **read-only** for them, and each writes only its own receipt, so they share no write lock and can execute in parallel. With distinct fee payers they also run on different threads. They are permissionless: a copy of the transaction writes the same receipt |
| D. Pool transaction: Finalize by CPI + insert or spend + close buffer and receipts | 1 (buffer + 4 receipts + authority + submitter + consumer PDA + the pool's own accounts: ~20 accounts, ~1,000 bytes [E], so it should fit a legacy transaction a browser wallet can sign; WP6/WP8 measure it) | the slot after C | One transaction verifies, consumes and pays back all transient rent: ~0.693 SOL [D] = buffer (128 + 98,560 bytes) × 6,960 lamports ≈ 0.687 SOL, plus 4 receipts × (128 + 80) × 6,960 ≈ 0.0058 SOL (DESIGN-V2's figure for its 158 KB proof was ~1.10 SOL) |

**Uniform shape (D6).** For both circuits: the same A, the same 26 chunks of the same sizes, the same 4 fragments with the same instruction data (digest + index), and the same Finalize accounts and data length (16 public-input felts). What remains is the pool instruction itself (insert or spend), which DESIGN-V2 lists as the inherent residual.

**CU padding.** Phase 1 depends on public bytes only and is identical in form for both circuits, so padding it hides nothing. Phase 2 runs in the pool transaction, which already names the operation. This spec therefore pads nothing. Question Q5 in §15 asks the founder to confirm that.

**Why not a chunk account per chunk.** Separate chunk accounts would remove even the in-block serialisation of B. The price is that D must close 26 more accounts: about 45 accounts, a transaction-v1 envelope, and no browser wallet. B lands in one slot either way, so the single buffer is kept.

**Latency** [E] (to be measured in Phase 6 against the 18.6 / 20.8 / 23.0 s gate):

- **Proof:** DESIGN-V2 estimated 1–2 s with the WP0d NTT. The hiding construction adds little work. The prover draws about 9,300 felts, derives 32,768 leaf salts (one SHA-256 block each: a few ms native, tens of ms in wasm32 [E]) and splits q, which only moves coefficients. It LDEs 34 base columns instead of DESIGN-V2's 36. The extension-field DEEP and FRI work roughly triples the post-commitment arithmetic, but the LDE NTTs of 34 + 24 columns at 2^15 points dominate. Measure native and wasm32.
- **After the proof:** three stages of about one slot each (~0.4 s), plus the RPC round trips and the confirmation level the client waits for. That is about 1.2–2.5 s if each stage is sent as soon as the previous one is seen at `processed`.
- **Account creation (A):** off the critical path.
- **Q1 and speed:** under option B of Q12 with batch inversion, a 12-query fragment is ~0.97M CU [D/E] (§11). Three fragments would then fit, which saves one transaction in the same slot and no latency. 4 × 9 stays the default.

## 11. Compute-unit estimates

Primitives [M] (WP0f, litesvm, cargo-build-sbf 3.1.9, sbpf v0): Felt mul 76.933, Felt add 12.180, Felt inv 10,556.9, F_p^3 mul (Karatsuba) 663.171, F_p^3 × F_p 227.139, SHA-256 node 161, path level 168.417, SHA-256 at 0.5 CU per byte. The leaf model here is 128.5 + 0.5·(bytes), calibrated on the 65-byte node [D]. An F_p^3 add is 3 Felt adds, ~36.5 [D]. A canonicity check is ~15 CU per felt [E].

Per query [D] (operation counts of `verify.rs` × the primitives; parsing and loops [E]):

| Part | Option A | Option B |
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

| Operation | Option A | Option B |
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

| Grouping | Option A | Option B | Share of the 1.4M cap |
|---|---|---|---|
| **4 × 9 (chosen)** | **~1.08M** (92k + 9 × 110k) | **~0.94M** (101k + 9 × 93k) | ~77% (A), ~67% (B) |
| 3 × 12 | ~1.41M: **over the cap** | ~1.22M | ~101% (A), ~87% (B) |

WP0f showed that the previous model was off by up to +46% per query when it moved to the extension field. So these are estimates WP6 must measure. 4 × 9 fits under either option, with ~23% (A) or ~33% (B) margin, and costs one more transaction in the same slot and nothing in latency.

**Optimisations left open**, to measure in WP6:

- **Batch inversion** of the 18 layer-0 denominators of a fragment (the TODO in `deep.rs`, Montgomery's trick). It takes 3 F_p^3 multiplies per point plus one `Ext3::inv` per fragment: ~-22.2k CU per query and +13.1k per fragment [D]. With it, 4 × 9 is ~0.89M (A) or ~0.75M (B), and 3 × 12 is ~1.15M (A) or ~0.97M (B).
- **Lazy reduction** in the 31-term inner products. Accumulate the u128 products and reduce once per limb: ~-11k CU per query under A, ~-5.5k under B [E].
- **gamma'_c = mu·gamma_c** (question Q4, option A only): one inner product instead of two, ~-16.5k per query [D]. It conflicts with the letter of audit F02 (independent coefficients), so it needs a decision. Option B removes the same inner product without that conflict.

Phase 2 is not estimated here: it is the AIR's cost at z (Poseidon2 rounds and periodic columns in F_p^3), and WP5 owns it. The recombination with z^951 is about 34 F_p^3 multiplies (the power, then 8 products and 8 powers), ~23k. DESIGN-V2's figure is 0.35–0.5M for the whole pool transaction [E].

## 12. Hiding: the theorem, its counts, the simulator, the random-oracle residual

Vocabulary, as in the 2026-09-23 analysis. *Identical distribution*: an algorithm given the statement and no witness outputs a transcript whose law equals the honest prover's, for every witness. *Statistical distance ε*: the two laws differ by at most ε in total variation. No stronger word is used. This section is proven on paper, is not executed, and has not been reviewed outside the project. WP7 tests it (§12.7), and the external audit of the master plan reviews it before any public sentence relies on it.

### 12.1 What v1's devices could not give, and what replaces them

- **v1's lift column** is the only affine route into v1's quotient. Its slope depends on column 0 (witness and mask), so the full view is identically distributed only on a rank event E_A. The best v1 statement is 2^-52.92 per proof whose challenges pass a public rank check (THEORY §4.5–§4.8). No prover change can make it exact. **v2: the randomized split (§6.2)** puts independent uniform randomizers t_i into the chunks through a public, invertible map. There is no rank condition left.
- **v1's randomizer column** was a trace column: opened at z and z·g, at g·x (v1 published next rows, F69), and reaching degree n - 3 only through its DEEP quotient. **v2: R** has no OOD value, is opened only at the FRI query points, and fills the whole FRI degree bound.
- **v1's next rows** were published (F69). **v2 opens no next row.** The points g·x_j that the quotient still fixes are counted in the mask from the start (§12.3).
- **v1's leaves were unsalted**, so its Merkle term rested on the leaves' own entropy (Lemmas 4–5 of THEORY §6). **v2 salts the trace and quotient leaves.**

Revision 1 of this spec copied the lift (2, then 3) and randomizer (3) columns. It would have inherited E_A. Revision 2 has no lift column and turns the 3 randomizer columns into R's coordinates.

### 12.2 The construction against HK24, and the two changes

HK24 (§18) proves a simulator with identical distribution against an honest verifier (their Theorem 7) for DEEP-ALI with the canonical split randomized by eq. (8). It needs witness randomizers of h >= 2(e·n_F + n_D) (eq. (10)), chunk randomizers of h_p >= n_F + n_D (eq. (9)), and the FRI mask R of Protocol 2: uniform on the batch degree bound, committed before the batching challenge, and opened only at the FRI query points (Lemma 2, the decoupling lemma). Here n_F = 1 (z; the translate z·g is the factor 2 in eq. (10)), n_D = 2q = 72, and e = 3. HK24 speaks of n_D query rounds; what its Lemma 1 needs is the number of domain points opened, and with pair leaves each query opens two. That gives h >= 150 and h_p >= 73.

Two changes keep every committed polynomial below degree n. Neither touches what the lemmas use:

1. **Row masks in place of v_H·r.** The mask part of a constrained column is Z_W·s, with s uniform of degree < b (THEORY Lemma 1). HK24 Lemma 1's proof needs only that the randomizer space maps onto the values at the Galois closure of the opened points. That holds for Z_W·F_p[X]_{<b} whenever b >= the closure's size, because Z_W and the closure's vanishing polynomial are coprime (no closure point lies in H). The price is an AIR requirement (A4b below).
2. **Stride m = n - h_p in place of k̂.** HK24 Lemma 4's proof uses that the t_i are independent and uniform with h_p >= n_F + n_D, and that at a point p the map from (t_i(p)) to the chunk values is triangular with diagonal p^m ≠ 0. Neither depends on the stride. The price is the composition bound (A4c).

### 12.3 The counts, per column and per opened point

Counting unit: one base-field dimension. For a polynomial with F_p coefficients, a value at a point of D0 counts 1, and a value at z or z·g counts 3 (the Galois closure of each has 3 points). For the chunks and R (F_p^3 coefficients) the unit is one F_p^3 value, with no closure factor. Counts are upper bounds: coinciding points only lower them. `zk.rs` pins every number.

| Polynomial | Coefficients | Per query: opened | Per query: fixed, not opened | OOD | Total the randomness must cover (q = 36) | Randomness it carries | HK24 bound | Margin at the minimum |
|---|---|---|---|---|---|---|---|---|
| each constrained column T_c (31) | F_p, degree < n | T(x_j), T(-x_j): 2 | T(g·x_j), T(-g·x_j): 2, through the recombined quotient at ±x_j | T(z), T(z·g): 2 × 3 = 6 | **4q + 6 = 150** base dims | b mask rows | eq. (10): 2(e·n_F + n_D) = 150 | 0 at b = 150 |
| R (3 mask columns, one F_p^3 polynomial) | F_p^3, degree < n | R(x_j), R(-x_j): 2 | none | none | 2q = 72 F_p^3 values (216 base dims) | all 1,024 F_p^3 coefficients (3,072 base dims): every row random | Lemma 2: uniform on the whole FRI bound (not a count) | not a count: no row of R may be fixed |
| each chunk ĉ_i (8) | F_p^3, degree < n | ĉ_i(x_j), ĉ_i(-x_j): 2 | none | ĉ_i(z): 1 | 2q + 1 = **73** F_p^3 values; k - 1 = 7 of the 8 chunk values are free at each point: 7 × 73 × 3 = **1,533** base dims | t_1..t_7: 73 F_p^3 coefficients each, 511 in all (1,533 base dims) | eq. (9): n_F + n_D = 73 | 0 at h_p = 73 |
| D̂ = D + R (FRI layer 0) | F_p^3, degree < n | D̂(±x_j): computed from the rows above, not sent | none | none | — | R | Lemma 2 | — |
| FRI layers 1–4 and the final polynomial | F_p^3 | 1 sibling per committed layer | none | none | 144 siblings + 32 coefficients | covered by R through Lemma 2 | — | layer 4 (64 coefficients against ~71 opened values) is determined by the view in almost every proof, and layer 5 is sent whole: both are public, and the simulator builds them |

**The IOP view in all** [D]: 31 × (72 + 6) + 216 + 3 × 8 × 73 + 3 × (144 + 32) = 2,418 + 216 + 1,752 + 528 = **4,914 base-field dimensions** (upper bound, `zk::VIEW_DIMS`). With b = 150 the witness keeps at most 874 rows per column, minus WP5's gate rows.

### 12.4 Theorem H (IOP level)

**Setting.** The IOP view is every field element an honest verifier reads: the 70 OOD values; per query, the two trace-tree rows (62 constrained felts and 6 mask felts), the 16 chunk values and the 4 FRI siblings; and the 32 final coefficients. Merkle caps and paths, salts, the nonce and the statement salt belong to the compiled proof (§12.5). A challenge tuple is ch = (alpha_0..63, z, the DEEP coefficients with beta_0, beta_1..beta_4, the 36 positions).

**Assumptions.**

- **A1 (randomness).** The mask rows of every constrained column, all 3n entries of the mask columns, the 7 × 73 coefficients of the t_i and the leaf-salt seed are independent and uniform: CSPRNG output, felts by rejection sampling. That the CSPRNG output is indistinguishable from uniform is the only computational assumption at the IOP level.
- **A2 (witness).** The witness satisfies the AIR on its rows.
- **A3 (honest verifier).** The challenges are independent of the prover's randomness. In the non-interactive proof they are random-oracle outputs on fresh commitments (§12.5).
- **A4 (AIR shape, WP5).** (a) The constraints read rows at offsets 0 and 1 only, plus public periodic columns. (b) Every constrained column has b >= 150 mask rows that no transition or boundary constraint reads, so the AIR holds for every value of them. (c) The composition polynomial has degree < 7,681. (d) No constraint reads the 3 mask columns.
- **A5 (view).** The wire carries exactly §7. There are no next-row openings. R has no OOD value and no DEEP term, and is opened only at ±x_j. The chunks are opened only at ±x_j and z.

**Theorem H.** Under A1–A5, there is an algorithm S_v2, polynomial in n and q, that takes the public inputs and ch and never the witness, and outputs a transcript with exactly the distribution of the honest IOP view, for every witness satisfying the AIR and every ch. The statistical distance is 0: there is no rank condition and no excluded event. The same holds for the joint law of (challenges, view) when the challenges follow the protocol's laws.

**Proof (sketch; HK24 Lemmas 1, 2 and 4 with the changes of §12.2).**

1. *Trace block.* Let P be the Galois closure of {z, z·g} ∪ {±x_j} ∪ {±g·x_j}. It has at most 6 + 4q = 150 points, and none lies in H. z ∉ F_p. D0 = 7·<omega> misses <omega>, which contains H. And z, z^p, z^(p^2), z·g, (z·g)^p, (z·g)^(p^2) are pairwise distinct. z has degree 3 over F_p, so its three conjugates differ. A conjugate of z·g equal to one of z would need z^(p^i) = g^(±1)·z for i = 1 or 2. Both cases reduce to z^p = g^(±1)·z, and then z = z^(p^3) = g^(±3)·z, so g^3 = 1, which is false (g has order 1,024). By §12.2 change 1 and HK24 Lemma 1, the values of each constrained column at P are uniform on F_p^(4q) × (F_p^3)^2 whenever b >= |P|. They are independent across columns and of everything below. The published values and the fixed values T(±g·x_j) are coordinates of this block.
2. *R at the query points.* R is uniform on F_p^3[X] of degree < 1,024, and at most 72 points are opened, so (R(±x_j)) is uniform on (F_p^3)^72, independent of step 1.
3. *Chunks.* At each p in {z} ∪ {±x_j} (at most 73 points), q(p) is a fixed function of the step-1 values at p and g·p (A4a) and of public data. The values (t_i(p)) at the at most 73 points are uniform (Vandermonde over F_p^3, h_p = 73). The map from them to (ĉ_0(p), …, ĉ_6(p)) minus q's blocks is triangular with diagonal p^m ≠ 0. So these 7 values per point are uniform and independent of steps 1–2. ĉ_7(p) = p^(-7m)·(q(p) - sum_{i<7} p^(i·m) ĉ_i(p)) is then fixed (§12.2 change 2, HK24 Lemma 4).
4. *FRI.* D is a fixed function of the committed polynomials and ch, of degree < n - 1. Given steps 1–3 and R(±x_j), R is uniform on {R' : deg R' < 1,024, R'(±x_j) = given}. So D̂ = D + R is uniform on A = {F : deg F < 1,024, F(±x_j) = D(±x_j) + R(±x_j)}, whatever D is (HK24 Lemma 2, for the fixed batching coefficients). The siblings and the final polynomial are a fixed function of D̂ and the betas.

The honest view therefore has this law: steps 1–3 as described, and step 4 the push-forward of Uniform(A). S_v2 samples exactly this law. □

**The simulator S_v2** (input: public inputs and ch; no witness, trace, mask, randomizer or salt):

1. Points: X_o = {±x_j} and X_i = {±g·x_j} from the positions, and z, z·g. Coinciding points merge (a repeated position, or g·x_i = ±x_j).
2. For each constrained column: uniform values at X_o ∪ X_i, and uniform T(z), T(z·g) in F_p^3.
3. R(y) uniform in F_p^3 for y in X_o.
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

### 12.6 What must never happen (each one voids Theorem H)

- A constrained column with fewer than 150 mask rows, or a constraint that reads a mask row.
- An AIR window wider than two rows. Each extra row offset adds 2q + 3 base dims per column.
- A t_i with fewer than 73 coefficients, or t_i reused across proofs.
- A row of R fixed, R opened anywhere but ±x_j, R given an OOD value, or R entering a DEEP quotient.
- A next-row opening put back on the wire, or any other extra opening. A new opened point must enter §12.3 before it enters the wire.
- A leaf salt that is published, reused, or derived from public data.

### 12.7 What WP7 measures (tests to run once the CPU is free)

Each test prints a positive control, so an instrument that always answers "ok" is caught.

- **V1, coverage of the v2 wire** (the instrument that would have caught F69). Every field element of the wire lands in exactly one named coordinate: 70 OOD values; per query 62 + 6 felts, 16 chunk values and 4 siblings; 32 coefficients; 4,914 base dims. *Mutation:* a next-row block added gives a count mismatch.
- **V2, Lemma 1 over the Galois closure.** For each constrained column, at real positions and z, the evaluation matrix of its mask rows at the closure has rank 150. *Mutation:* b = 149 gives rank 149.
- **V3, chunk randomizers.** The Vandermonde at the at most 73 points has rank 73. *Mutation:* h_p = 72 fails.
- **V4, the split.** On honest proofs, sum z^(i·951) ĉ_i(z) = q(z) and every chunk has degree < n. `tests/skeleton.rs` already checks this at a point.
- **V5, decoupling.** R's 3n values come from the CSPRNG (a provenance guard like v1's `mask_api.rs`). *Mutations:* one row of R fixed makes one linear functional of D̂ witness-dependent, which a two-witness test detects. R also opened at z moves the V1 count.
- **V6, relation battery.** On honest proofs and on S_v2's output: the phase-2 identity, the per-row identities at coincidences, the folds, the terminal check and the low-degree relations of layer 4. Every residual must be exactly 0.
- **V7, S_v2 through the verifier.** With a test-only `Sha256` backend that answers programmed points, the simulated proof must verify in all 4 fragments and in phase 2.
- **V8, distribution tests** (secondary: they cannot see an algebraic identity). Collision, one-sample χ² on the top byte, and Kolmogorov–Smirnov, honest against S_v2. *Negative control:* all-zero masks must fail.
- **V9, reuse.** Two proofs of one witness share no 8-byte word at an equal offset outside the structural constants. Salts differ across leaves and proofs.

## 13. Soundness

Figures come from `docs/SECURITY-LEVELS.md`, truncated, each with its regime. They cover profile R as the calculator models it: n = 1,024, w = 36, k = 8, rate 1/32, q = 36, g = 16, e = 3, **r = 10 folds**, L = w + k = 44, union bound.

- **Johnson (BCIKS20, theorem, the headline):** 105 bits, classical, in the random-oracle model.
- **Unique decoding (theorem):** 50 bits.
- **Quantum (CMS19, half of the classical figure, capped by SHA-256):** 52 bits under Johnson.

**What this spec changes against that model.** None of the figures above describes this format until the calculator is re-run.

1. **5 folds instead of 10.** The final domain is 1,024 points with a degree bound of 32, so the rate stays 1/32. The fold rounds are separate terms of the union bound, so removing five of them removes five fold terms and adds none. The query term depends on the rate, on rho+ and on q, all unchanged.
2. **L.** The batch is the affine space R + span{f_i}: R enters with coefficient 1 (HK24 eq. (2), Aurora's masked low-degree test), and the calculator counts the offset as one more function. Option A of Q12: L = 2·w_c + k + 1 = 71. Option B: L = w_c + k + 1 = 40. Against the modelled 44, the batching term, which scales with (L - 1/2), moves by about -0.70 bit (A, log2(70.5/43.5)) or +0.14 bit (B, log2(43.5/39.5)) [D], before m is re-optimised. The conjectured field floor counts L + 1 as well.
3. **rho+ = (n + 2)/|D0| is unchanged.** Every committed polynomial has degree < n: the row mask keeps the trace below n, the stride keeps the chunks below n, and R has degree < n. Revision 1 would have needed the same. HK24's own route (degree n + h) would have changed rho+ and cost one more FRI commitment.
4. **The DEEP identity's degree in z** is at most (k - 1)·m + n + deg Z (Z the constraints' zerofier), below the calculator's k(n + 1) + n - 1. The calculator's term stays an upper bound.
5. **Nothing else.** The salts do not enter soundness. The t_i are part of the committed chunks, and the verifier's check is the same identity whatever the chunks are. R is committed in the trace tree, before every challenge, as HK24 Protocol 2 requires.

The calculator also says that the L functions are batched "with the powers of one challenge", while v2 draws independent coefficients (audit F02). Independent coefficients are the case the batching theorems bound directly. That does not remove the L change above; the regime text should state both, and the affine offset R, on the next calculator change.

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
| length varies by circuit (74–95 KB) | one length, 98,496 bytes |
| one or two monolithic verify instructions | 4 order-free fragments + Finalize by CPI |
| SHA-256 of the public inputs, no submitter | salted digest bound to the submitter and the deployment |
| tree id absent from leaves | tree id in every leaf |
| full view: statistical, 2^-52.92 per certified proof | full view: identical distribution (Theorem H) |

## 15. Open questions

| # | Question | Recommendation |
|---|---|---|
| Q1 | Fragments: 4 × 9 or 3 × 12 | 4 × 9: ~1.08M (A) or ~0.94M (B), under the cap either way. 3 × 12 is ~1.41M under A, over the cap. Under B with batch inversion it is ~0.97M, so it could come back after WP6 measures it |
| Q2 | Folds: 5 (final 32 coefficients) or DESIGN-V2's 10 | 5: 20 KB smaller, fewer CU, no fold term added. Condition: the calculator re-run with 5 folds AND the L of §13 |
| Q3 | Lift columns: 2 or 3 | **Closed: none.** The randomized split replaces them (§12.1) |
| Q4 | gamma'_c = mu·gamma_c (option A only; ~-16.5k CU per query) | no for now, because audit F02 asks for independent coefficients; option B of Q12 gives the same saving without the conflict |
| Q5 | CU padding | none (§10) |
| Q6 | beta_0 inside the DEEP draw, or a transcript step "fold without commitment" in p01-transcript-v2 | either is sound; a dedicated step is clearer and costs WP3 one enum value and new vectors |
| Q7 | Insert race: C6v2 proves old_root → new_root, so two concurrent inserts invalidate one another and the loser must re-prove | acceptable at today's traffic (~3-4 deposits a day); WP8 decides whether to queue |
| Q8 | Chunk upload needs transaction v1 (26 × 3,840 B). The legacy fallback is ~99 transactions of ~1,000 B | keep the v1 client path (`txv1.ts`); the fallback stays for wallets |
| Q9 | The prover is not constant-time (WP2 F3) | out of WP4 scope; WP9 decides whether the prover needs it |
| Q10 | `deployment` = the consuming program id (zk_shielded), seen by the verifier through the consumer PDA signer | confirm (WP3 left the field "to confirm or remove") |
| Q11 | C6v2's 3 padding felts of public inputs | keep (uniform Finalize data); the verifier refuses non-zero padding |
| Q12 | DEEP: separate gamma_c and gamma'_c (option A, L = 71) or one two-point quotient per column (option B, L = 40) | **Open.** How each option interacts with the construction is set out after this table. Decide with the calculator re-run and the WP6 measurement. B matches the calculator's model and is ~16.5k CU per query cheaper |
| Q13 | Leaf salt: 32 bytes or 16 | 32: leaf term q_H·2^-241 instead of q_H·2^-113, and room for a square-root loss in a quantum analysis. It costs 1,152 bytes per proof, still 26 chunks |
| Q14 | Mask rows b: exactly 150 or with a margin | WP5 picks b >= 150 from its row budget. A margin keeps the theorem valid if q or the AIR window grows (each extra query needs 4 more rows), at one witness row per extra mask row |
| Q15 | k = 8 needs a composition degree < 7,681; k = 9 allows < 8,632 | WP5 bounds the degree. k = 9 costs 1,752 bytes and a **27th chunk** (§7), one more OOD value and one more delta |

**Q12, how each option interacts with the construction.**

- **What is the same under both options.** Theorem H holds unchanged. D is computed by the verifier's formula from the view, and R decouples FRI from D whatever D's form is. The mask counts are unchanged (150 per column, 73 per chunk randomizer, R on the whole bound), because the fixed points g·x_j come from the quotient, not from DEEP. The 70 OOD values, the wire format and the proof size are unchanged too.
- **What differs.**
  - L for the calculator: 71 (A) against 40 (B).
  - The DEEP draw: 71 coefficients (A) against 40 (B), which changes `NUM_DEEP_COEFFS`, `deep.rs` and the transcript vectors.
  - The CU: ~110k (A) against ~93k (B) per query.
  - The degree of D's trace part: n - 2 (A) against n - 3 (B). This mattered for v1's randomizer and does not matter for R.

## 16. What WP5, WP6, WP7 and WP9 must do

**WP5 (the AIRs of C6v2 and C7v2).**

1. Read rows at offsets 0 and 1 only (T(X), T(g·X)), plus public periodic columns (A4a).
2. Give every committed constrained column at least 150 mask rows filled from the prover's `Csprng`. No transition or boundary constraint may read them: gate them off, including the transitions into and out of the mask block and the wrap-around (A4b). A column that must be fully determined by the witness cannot be committed; make it a public periodic column.
3. Keep the witness within 1,024 - b rows (874 at b = 150), gate rows included, and pick b (Q14).
4. No lift columns and no randomizer columns: the three mask columns belong to the prover, not to the AIR (A4d).
5. Bound the composition polynomial's degree below 7,681 and state the bound. Above it, k = 9 (Q15).
6. Implement `AirV2::quotient_at_z` over the 31 constrained columns, and `AirProver::quotient_coeffs` (degree < 7,681). Confirm w_c, which moves `params.rs` and the `layout.rs` pins (§7 variants).
7. Put boundary constraints on witness rows only.

**WP6 (the verifier-v2 program).**

1. Parse the 98,496-byte format (§7): 34-felt rows, two salts per query, 70 OOD values. The buffer is 98,560 bytes, with 26 chunks, the last one 2,496 bytes.
2. Hash the salted trace and quotient leaves as H(0x00 ‖ id ‖ salt ‖ lo ‖ hi) and the unsalted FRI leaves as before. Salts get no canonicity check.
3. Run DEEP over the 31 constrained columns only. Add R(x) = F_p^3(r0, r1, r2) from the row's last three felts to get D̂, and fold D̂. R gets no OOD value and no DEEP term.
4. Phase 2: recombine the chunks with stride 951 (`recombine_quotient`).
5. Measure the CU: option A against B (Q12), batch inversion, lazy reduction, 4 × 9 against 3 × 12 (Q1), and phase 2.
6. Keep the fragment, receipt and Finalize envelope of §8–§10 unchanged.

**WP7 (the hiding evidence).** V1–V9 of §12.7, as CI tests over several witnesses and real query layouts, not a hand-run `#[ignore]`. Plus the mutations named there. Then have §12 reviewed by the external audit before any public sentence relies on it.

**WP9 (the clients).** Implement `Csprng` over the platform CSPRNG (felts by rejection sampling). Draw the mask rows, R's 3 × 1,024 values, the 1,533 felts of the t_i, the leaf-salt seed and the statement salt fresh for every proof. Never log or persist the seed. Upload 26 chunks.

**WP3 (transcript) and the calculator lane.** WP3 needs no change beyond the counts of §5. For the calculator, the inputs of §13: 5 folds, a final polynomial of 32 on 1,024 points, L = 71 or 40 per Q12, and the DEEP degree kept.

## 17. Gate: the builds and tests to run later

Nothing in this lane was compiled or run: a live benchmark needed the CPU idle. The crate is its own workspace, so with `CARGO_TARGET_DIR` unset its build output lands in `v2/compact-v2/target/`. `v2/compact-v2/.gitignore` ignores that directory; setting `CARGO_TARGET_DIR` to a path outside the repository is still preferred. The later gate runs, from the repository root:

1. `cargo build --manifest-path v2/compact-v2/Cargo.toml` (creates `v2/compact-v2/Cargo.lock`; then use `--locked`).
2. `cargo build --manifest-path v2/compact-v2/Cargo.toml --all-features`, which also builds `prover.rs` and `CapTree`.
3. `cargo test --manifest-path v2/compact-v2/Cargo.toml --release --all-features`. `tests/skeleton.rs` has 11 tests (10 without the `prover` feature): layout numbers, transcript shape, domain orders, one fold, the final polynomial, a Merkle walk to a cap, salted leaves and salt derivation, the hiding counts, R's coordinates in a row, the DEEP draw layout, and the randomized split (degree < n, recombination at a point, refusal past the bound). The `const` asserts in `params.rs`, `layout.rs`, `envelope.rs` and `zk.rs` fail at compile time if a number here is wrong.
4. `cargo clippy --manifest-path v2/compact-v2/Cargo.toml --all-features --all-targets -- -D warnings`.
5. no_std check: `cargo build --manifest-path v2/compact-v2/Cargo.toml --no-default-features --target x86_64-unknown-none` (the check the WP2+WP3 gate calls the only real one), and `--target wasm32-unknown-unknown`.
6. The v2 workspace is unaffected: `cargo test --manifest-path v2/Cargo.toml --workspace --release --all-features --locked`. The new crate is its own workspace, so this must stay green unchanged.
7. The calculator for this format (§13). For the v2 profiles: `V2_FRI_FINAL_POLY_SIZE` = 1,024 with a degree bound of 32, and `batched_functions()` = 2·31 + 8 + 1 = 71 (option A) or 31 + 8 + 1 = 40 (option B). It feeds both the batching term and the conjectured floor. The comment on `V2_TRACE_WIDTH` (31 + 2 lift + 3 randomizer) no longer describes v2. Then run `cargo test --locked --manifest-path tools/security-levels/Cargo.toml` and regenerate `docs/SECURITY-LEVELS.md`. That is a separate lane's file; it is listed here because §13 depends on it.
8. A wording check: no forbidden claim in `v2/compact-v2/**` (the house list).
9. After 1–6 are green: add `"compact-v2"` to the members of `v2/Cargo.toml`, drop the crate's own `[workspace]` and `[profile]` tables, and re-run step 6.

## 18. References

- [HK24] U. Haböck and Al Kindi, IACR ePrint 2024/1037, revision of 2025-02-20: Protocol 2 and eq. (2) (the FRI mask R), Lemma 1 (extension-field queries, Galois closure), Lemma 2 (decoupling), Theorem 4, §4.1 eq. (7)–(10), Lemma 4 and Theorem 7 (the canonical split, randomized), §5 (costs), footnote 3. https://eprint.iacr.org/2024/1037
- [Aurora] E. Ben-Sasson, A. Chiesa, M. Riabzev, N. Spooner, M. Virza, N. Ward, EUROCRYPT 2019, IACR ePrint 2018/828: the masked low-degree test that HK24 Protocol 2 reviews. https://eprint.iacr.org/2018/828
- [BCS16] E. Ben-Sasson, A. Chiesa, N. Spooner, *Interactive Oracle Proofs*, TCC 2016-B, IACR ePrint 2016/116: the compiler, salted Merkle leaves (§3.2, Lemma 3.4), Lemma 7.5. https://eprint.iacr.org/2016/116
- [GWC19] A. Gabizon, Z. Williamson, O. Ciobotaru, *PLONK*, IACR ePrint 2019/953: the telescoping split HK24 eq. (8) takes. https://eprint.iacr.org/2019/953
- [BCIKS20] E. Ben-Sasson, D. Carmon, Y. Ishai, S. Kopparty, S. Saraf, *Proximity Gaps for Reed-Solomon Codes*, IACR ePrint 2020/654. https://eprint.iacr.org/2020/654
- [Hab22] U. Haböck, *A summary on the FRI low-degree test*, IACR ePrint 2022/1216 (the batched Johnson bound the calculator uses). https://eprint.iacr.org/2022/1216
- [DEEP-FRI] E. Ben-Sasson, L. Goldberg, S. Kopparty, S. Saraf, IACR ePrint 2019/336. https://eprint.iacr.org/2019/336
- [CMS19] A. Chiesa, P. Manohar, N. Spooner, *Succinct Arguments in the Quantum Random Oracle Model*, TCC 2019, IACR ePrint 2019/834. https://eprint.iacr.org/2019/834
- [CY24] A. Chiesa, E. Yogev, *Building Cryptographic Proofs from Hash Functions*, 2024. https://snargsbook.org/
- In the repository and the v2 run: `docs/zk-simulation-argument.md` (the withdrawn v1 argument, F69), `stark/tests/next_row_openings_are_published.rs` (F69's measurement), `stark/src/compact/zk_hiding.rs` (v1 instruments), and the 2026-09-23 analysis (`zk-proof/THEORY.md`, `ATTACKS.md`, `ARCHIVE.md`, `ZK-PROOF-PLAN.md`).
