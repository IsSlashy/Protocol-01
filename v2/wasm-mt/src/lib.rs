//! `p01-v2-wasm-mt`: the threaded build of the v2 client prover (founder
//! decisions D22 and D38), a second blob beside the single-thread one
//! (`p01-v2-wasm`, whose bytes this crate does not touch). A page loads it
//! only when it is cross-origin isolated and has `SharedArrayBuffer`; any
//! other page keeps the single-thread blob.
//!
//! Same prover, same proofs: `vjs_prove_mt` is `p01_v2_wasm::prove_vjs_with`
//! (the same witness check, the same OS randomness source, the same
//! `prove`), run with the pool of this module as the executor of the
//! prover's parallel stages (`p01_compact_v2::par`). For equal randomness
//! the proof bytes are the single-thread ones
//! (`v2/par/tests/prover_bytes_threads.rs`, and the wasm32 probe of the lane).
//!
//! The threads: wasm32 cannot start one. The loader instantiates this module
//! once per Web Worker on one shared memory; each pool worker calls
//! [`mt_worker_entry`], which returns only at [`mt_pool_shutdown`]. The
//! thread count is the loader's (one fixed count for every client, D38): the
//! pool takes whoever joins and never reads the device's core count. A pool
//! worker whose call traps must call [`mt_worker_died`] on its own instance.
//!
//! What is wiped is in [`wipe`]. This crate has three `allow(unsafe_code)`
//! sites: the allocator and the stack wipe of `wipe`, and the report of a
//! dead worker.
#![deny(unsafe_code)]

pub mod wipe;

use std::sync::{Arc, OnceLock};

use p01_compact_v2::par;
use p01_par::Pool;
use p01_v2_wasm::{prove_vjs_with, OsCsprng};
use wasm_bindgen::prelude::*;

#[global_allocator]
static ALLOC: wipe::ZeroOnFree = wipe::ZeroOnFree;

static POOL: OnceLock<Pool> = OnceLock::new();

/// The blob's pool. Every pool thread wipes its stack when it leaves a job.
pub fn pool() -> &'static Pool {
    POOL.get_or_init(|| Pool::with_after_job(Arc::new(wipe::stack)))
}

/// The proof, with every secret-bearing frame below this one: never inlined,
/// so the stack wipe of its caller covers its frame and its callees'.
#[inline(never)]
fn prove(witness: &[u8], public: &[u8], deployment: &[u8], submitter: &[u8], profile: u8) -> Result<Vec<u8>, String> {
    let r = par::with_executor(pool().executor(), || {
        prove_vjs_with(witness, public, deployment, submitter, profile, &mut OsCsprng)
    });
    // A stage that ran twice (a pool thread died) is the loader's to act on: it reads `mt_pool_dead`.
    let _ = par::take_fallbacks();
    r
}

/// The threaded build's interface version (the loader refuses another).
#[wasm_bindgen]
pub fn mt_abi_version() -> u32 {
    1
}

/// `vjs_prove` of the single-thread blob, on the pool: the same arguments,
/// the same proof format, the same refusals. Before it returns, proved or
/// refused, the OS source's JS scratch is overwritten and the proving
/// thread's stack is wiped; the heap blocks were zeroed as they were freed.
#[wasm_bindgen]
pub fn vjs_prove_mt(witness: &[u8], public: &[u8], deployment: &[u8], submitter: &[u8], profile: u8) -> Result<Vec<u8>, JsError> {
    let r = prove(witness, public, deployment, submitter, profile);
    wipe::os_scratch();
    wipe::stack();
    r.map_err(|e| JsError::new(&e))
}

/// A pool thread's whole life: called once by each pool worker on its own
/// instance, it returns at [`mt_pool_shutdown`], its stack wiped.
#[wasm_bindgen]
pub fn mt_worker_entry() {
    pool().worker_main();
    wipe::stack();
}

/// Called by a pool worker, on its own instance, from the catch of a
/// [`mt_worker_entry`] call that trapped: the chunk it was running is lost,
/// the proof in flight runs that stage again on the proving thread, and
/// [`mt_pool_dead`] counts it.
#[wasm_bindgen]
#[allow(unsafe_code)]
pub fn mt_worker_died() {
    // SAFETY: the loader's pool worker calls this once, from the catch of the
    // trapped `mt_worker_entry` call of this same instance and thread, and
    // calls nothing else afterwards (`p01_par::Pool::worker_died`'s contract).
    unsafe { pool().worker_died() }
}

/// Pool workers inside [`mt_worker_entry`] now.
#[wasm_bindgen]
pub fn mt_pool_joined() -> u32 {
    pool().joined() as u32
}

/// Pool workers that reported a trap since the module was instantiated. Not
/// zero: the loader drops the build.
#[wasm_bindgen]
pub fn mt_pool_dead() -> u32 {
    pool().dead() as u32
}

/// End every pool worker's [`mt_worker_entry`]: from now on no pool worker
/// claims a chunk; one inside a job ends the chunk it holds and leaves.
#[wasm_bindgen]
pub fn mt_pool_shutdown() {
    pool().shutdown();
}
