//! The SHA-256 backend. `hashv` hashes the concatenation of `parts`; it is the
//! exact shape of Solana's `sol_sha256` syscall, so an SBF verifier implements
//! this trait with the syscall and no buffer.

pub trait Sha256 {
    fn hashv(parts: &[&[u8]]) -> [u8; 32];
}

/// Software SHA-256 (RustCrypto `sha2`, no_std) for the prover, wasm32 and tests.
#[cfg(feature = "sha2")]
#[derive(Clone, Copy, Debug, Default)]
pub struct Sha2Backend;

#[cfg(feature = "sha2")]
impl Sha256 for Sha2Backend {
    #[inline]
    fn hashv(parts: &[&[u8]]) -> [u8; 32] {
        use sha2::Digest;
        let mut h = sha2::Sha256::new();
        for p in parts {
            h.update(p);
        }
        h.finalize().into()
    }
}
