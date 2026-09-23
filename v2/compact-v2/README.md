# p01-compact-v2

The compact STARK proof of Protocol 01 v2, profile R (work package WP4). One shape serves C6v2 (insert) and C7v2 (spend).

- **Specification:** [`SPEC.md`](SPEC.md). It covers the wire format byte by byte, the transcript order, the fragment boundaries, the compute-unit estimates, the speed design, and the hiding theorem with its counts and its random-oracle residual.
- **Size:** 98,496 bytes for every proof, uploaded in 26 chunks of up to 3,840 bytes and verified in 4 independent fragments of 9 queries.
- **Hiding:** the construction of Haböck and Al Kindi, IACR ePrint 2024/1037, §4.1 (https://eprint.iacr.org/2024/1037). Every constrained column has at least 150 mask rows. The quotient split is randomized. A FRI mask polynomial R is opened only at the FRI query points. No next-row openings travel, and the trace and quotient leaves are salted. With these, a simulator that never sees the witness produces the whole verifier view of the interactive proof with the identical distribution, and the compiled proof adds a random-oracle residual stated in `SPEC.md` §12.5. The argument is on paper; WP7 tests it.
- **Status: skeleton, not compiled yet.** It holds the layout constants (pinned by `const` asserts), the verifier arithmetic (salted Merkle walk to a cap, the layer-0 function D̂ = D + R at a point, FRI fold, terminal check, transcript replay, fragment and phase-2 checks), the on-chain byte layouts, and a prover made of signatures, the randomness draws, the randomized split and TODOs. The gate in `SPEC.md` §17 builds and tests it.
- **Dependencies:** `p01-ext3` (F_p and F_p^3), `p01-transcript-v2` (Fiat-Shamir, statement digest) and `p01-poseidon2` (the note-tree digests carried by the public inputs). The proof's own Merkle trees use SHA-256, because it is a syscall on SBF.
- **Workspace:** the crate is its own workspace until its initial green gate, so an unfinished crate cannot break `cargo test --workspace` in `v2/`. After that gate it joins the members of `v2/Cargo.toml`.
- **Licence:** PolyForm Strict 1.0.0 (Volta Team), the repository's `LICENSE`.
