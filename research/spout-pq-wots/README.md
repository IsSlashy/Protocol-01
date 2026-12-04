# Styx WOTS and LMS on Solana, measured for Spout

Question: can a post-quantum signature replace the Ed25519 quote check in Spout's `leveraged_buy`
(spoutVault `leverage_quote.rs`)? The quote signer is one backend key that signs many quotes, so
the verifier checks a Styx WOTS signature (W=16, 67 chains, SHA-256, the chain rule of
specter-sdk `wotsVerify`) and a Merkle path to a root that stands for 2^h one-time keys.

The public key is not sent: the program finishes each chain from the signature and hashes the
result. That is 2,144 bytes instead of the SDK's 4,288 (signature plus public key).

## Results (LiteSVM 0.7.1, cargo build-sbf, 4 Dec 2026)

| Height | Random digests, avg (64 runs) | Random, max | Worst digest (all nibbles 15) | Best (all 0) | Bytes in the buffer |
|---|---|---|---|---|---|
| 0 | 77,938 CU | 92,856 CU | 144,697 CU | 8,555 CU | 2,144 |
| 20 | 81,375 CU | 96,293 CU | 148,134 CU | 11,992 CU | 2,784 |

- About 144 CU per chain step (101 for the sha256 syscall, Agave 2.3.13 costs, the rest is the
  program), and about 172 CU per Merkle level.
- Even the worst digest stays under the default 200,000 CU per instruction.
- The bytes do not fit a 1,232-byte transaction: the signature and path go in a buffer account
  first (3 writes), as `p01_stark_verifier_v2::write_chunk` does for proofs.
- A changed message and a wrong root are both rejected.
- `matches_the_styx_sdk_vector` checks this Rust port against the SDK build (Styx 525f7057).

## LMS, the standard version (RFC 8554, LMS_SHA256_M32 with LMOTS_SHA256_N32_W4)

Every chain step is keyed by the tree id, the leaf, the chain and the step, and the message hash
takes a randomizer: what the plain Styx chains lack. Checked against real signatures from
hbs-lms 0.1.1 (Fraunhofer AISEC): the off-chain port reaches hbs-lms's root for all 32 leaves
of an H5 key, and the program verifies all 32 on chain. A changed quote, a wrong root and a
flipped signature byte are rejected. The message is the 176-byte quote itself.

| Tree | CU | Bytes in the buffer |
|---|---|---|
| H5 (32 quotes), 32 real signatures | avg 87,076, max 97,090 | 2,348 |
| H20 (a million quotes), one signature | 92,932 | 2,828 |

About 10 % above the plain Styx chains (each step hashes 55 bytes instead of 32), still well
under 200,000 CU. The prototype accepts any H5 to H25 type: production must pin the LMS and
LM-OTS types to the key's own.

## Run

    cargo build-sbf --sbf-out-dir <out>
    PQ_WOTS_SO=<out>/spout_pq_wots.so cargo test --release -- --nocapture

## Not covered here

- The backend's state: a counter so a leaf is never used twice (NIST SP 800-208 rules for
  stateful hash-based signatures), and where it lives.
- Generating a 2^20 tree, and where the backend keeps its state.
