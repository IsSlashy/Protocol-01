# Styx WOTS on Solana, measured for Spout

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

## Run

    cargo build-sbf --sbf-out-dir <out>
    PQ_WOTS_SO=<out>/spout_pq_wots.so cargo test --release -- --nocapture

## Not covered here

- The chains have no per-chain key or mask. For one key that signs up to 2^20 quotes, the
  standard (WOTS+ in XMSS, RFC 8391, or LMS, RFC 8554; NIST SP 800-208) is the safer choice, and
  the backend must keep a counter so a leaf is never used twice.
- Generating a 2^20 tree, and where the backend keeps its state.
