//! Protocol 01 security levels: one source of truth for the STARK parameters,
//! and the calculator that turns them into the figures of
//! `docs/SECURITY-LEVELS.md`.
//!
//! # Where the parameters come from
//!
//! * **v1, the deployed verifier.** The eight `CircuitConfig` constants,
//!   `get_circuit_config` and `GRINDING_BITS` are read from
//!   `programs/p01_stark_verifier/src/compact_proof.rs` itself: the module
//!   below is that file, compiled into this crate through `#[path]`, not a
//!   copy of its numbers. The same goes for `MODULUS` in `goldilocks.rs`. A
//!   change to either file changes the calculator's output, and then
//!   `tests/generated_doc.rs` fails until `docs/SECURITY-LEVELS.md` is
//!   regenerated.
//! * **v2.** `params.rs` holds profiles Q, R and R-128 in the format
//!   `v2/compact-v2` implemented under WP4, profile V48, the value
//!   join-split shape (WP4b, founder decision D-V2), and profile V36, its
//!   fallback (WP4b, founder decision D-V19), all over F_p^3; and profile
//!   V61, the value join-split shape over F_p^4 that `v2/compact-v2`
//!   implements alone since lane ext4 (2026-11-04). Profile R was decided at
//!   the D1 gate; none of them is deployed. `tests/v2_format.rs` holds V61
//!   to the crate's own compile-time pins, and R, V48 and V36 to the pins it
//!   had at commit 5d2ef286 (a frozen copy in `tests/data/`). V48 and V36
//!   are not in the published document; V61, the profile the verifier v2
//!   pins, is (its own section since the audit of 2026-12-04, plan lot D,
//!   step D3; `tests/v61_line.rs`), and `--terms` prints it.
//!
//! # Commands
//!
//! ```text
//! cargo run  --manifest-path tools/security-levels/Cargo.toml             # print the document
//! cargo run  --manifest-path tools/security-levels/Cargo.toml -- --write  # regenerate docs/SECURITY-LEVELS.md
//! cargo run  --manifest-path tools/security-levels/Cargo.toml -- --check  # exit 1 if the file is stale
//! cargo run  --manifest-path tools/security-levels/Cargo.toml -- --terms  # every term, every regime
//! cargo test --manifest-path tools/security-levels/Cargo.toml
//! ```

/// The verifier's field, compiled from the verifier's own file.
#[allow(dead_code, unused_imports, clippy::all)]
#[path = "../../../programs/p01_stark_verifier/src/goldilocks.rs"]
pub mod goldilocks;

/// The verifier's circuit configurations, compiled from the verifier's own
/// file. Only the `CircuitConfig` constants, `get_circuit_config` and
/// `GRINDING_BITS` are used here; the proof parser comes along unused.
#[allow(dead_code, unused_imports, clippy::all)]
#[path = "../../../programs/p01_stark_verifier/src/compact_proof.rs"]
pub mod compact_proof;

pub mod calc;
pub mod params;
pub mod prose;
pub mod render;

use std::path::PathBuf;

/// The repository root, resolved from this crate's manifest directory.
pub fn repo_root() -> PathBuf {
    let here = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let root = here.join("..").join("..");
    root.canonicalize().unwrap_or(root)
}

/// Where the generated document lives, relative to the repository root.
pub const DOC_PATH: &str = "docs/SECURITY-LEVELS.md";
