//! The prover's parallel stages (founder decision D22): the macros its heavy
//! loops are written with and, in the threaded build (feature `threads`),
//! what runs them on several threads.
//!
//! Without the feature (the single-thread client blob, every native default,
//! every verifier build) each macro expands to the plain iterator, loop or
//! call it stands for, token for token what the prover held before D22: no
//! thread code is compiled and the single-thread blob keeps its bytes
//! (`scripts/ci/wasm-repro-v2.mjs`).
//!
//! With the feature each macro cuts its index range into chunks
//! ([`chunk_len`]) and runs the SAME body tokens on every chunk, each chunk
//! with its own copy of the loop's scratch variables, then joins the chunks'
//! outputs in index order. A chunk's output depends on its indices alone, and
//! field arithmetic and SHA-256 are exact, so the joined output is the
//! sequential one whatever thread ran which chunk, and so are the proof bytes
//! (`v2/par/tests/prover_bytes_threads.rs`). No transcript operation and no
//! draw of the prover's randomness is inside a parallel stage: they stay on
//! the proving thread, in the order of `prover.rs`.
//!
//! Who runs the chunks: the executor installed on the proving thread for the
//! time of a proof ([`with_executor`]; `p01-par`'s pool in the threaded blob
//! and in the tests). With no executor, or inside a chunk, the chunks run on
//! the calling thread in index order. An executor that reports a chunk lost
//! (a pool thread died) has the whole stage run again on the calling thread,
//! so a proof is never built from a stage that did not end.

/// `par_map!(grain G; [scratch, ...] A..B => |i| value)`: the `Vec` of
/// `value` for every i of `A..B`, in order. `scratch` names the variables the
/// closure mutates as work space: in the threaded build each chunk gets its
/// own clone of them. `G` is the least number of indices worth a chunk.
#[cfg(not(feature = "threads"))]
#[macro_export]
macro_rules! par_map {
    (grain $g:literal; [$($scratch:tt)*] $r:expr => $f:expr) => {
        $r.map($f).collect()
    };
}

/// `par_map!` of the threaded build: see the plain one.
#[cfg(feature = "threads")]
#[macro_export]
macro_rules! par_map {
    (grain $g:literal; [$($s:ident),*] $r:expr => $f:expr) => {{
        $(let _ = &mut $s;)*
        $crate::par::map_range($r, $g, &|__range: ::core::ops::Range<usize>| {
            $(#[allow(unused_mut)] let mut $s = ::core::clone::Clone::clone(&$s);)*
            $crate::par::each(__range, $f)
        })
    }};
}

/// `par_map_slice!(grain G; [scratch, ...] slice => |x| value)`: the `Vec` of
/// `value` for every element of `slice`, in order ([`par_map!`] over a slice).
#[cfg(not(feature = "threads"))]
#[macro_export]
macro_rules! par_map_slice {
    (grain $g:literal; [$($scratch:tt)*] $xs:expr => $f:expr) => {
        $xs.iter().map($f).collect()
    };
}

/// `par_map_slice!` of the threaded build: see the plain one.
#[cfg(feature = "threads")]
#[macro_export]
macro_rules! par_map_slice {
    (grain $g:literal; [$($s:ident),*] $xs:expr => $f:expr) => {{
        $(let _ = &mut $s;)*
        let __xs = &$xs[..];
        $crate::par::map_range(0..__xs.len(), $g, &|__range: ::core::ops::Range<usize>| {
            $(#[allow(unused_mut)] let mut $s = ::core::clone::Clone::clone(&$s);)*
            $crate::par::each_ref(&__xs[__range], $f)
        })
    }};
}

/// `par_for!(grain G; [scratch, ...] out; for i in A..B { ...; out.push(v); })`:
/// the loop as written, which pushes one value per index onto the `Vec`
/// `out`. A scratch entry is a name (each chunk works on a clone) or
/// `name = |start: usize| value` for a variable the loop carries from one
/// index to the next: `value` is what it holds when the loop reaches index
/// `start`. In the threaded build each chunk runs the same loop body on its
/// own `out` and scratch, and the chunks' `out` are appended in index order.
#[cfg(not(feature = "threads"))]
#[macro_export]
macro_rules! par_for {
    (grain $g:literal; [$($scratch:tt)*] $out:ident; for $i:ident in $lo:tt..$hi:tt $body:block) => {
        for $i in $lo..$hi $body
    };
}

/// `par_for!` of the threaded build: see the plain one.
#[cfg(feature = "threads")]
#[macro_export]
macro_rules! par_for {
    (grain $g:literal; [$($s:ident $(= $init:expr)?),*] $out:ident; for $i:ident in $lo:tt..$hi:tt $body:block) => {{
        $(let _ = &mut $s;)*
        let __chunks = $crate::par::map_range($lo..$hi, $g, &|__range: ::core::ops::Range<usize>| {
            $(#[allow(unused_mut)] let mut $s = $crate::par_scratch!($s, __range $(, $init)?);)*
            #[allow(unused_mut)]
            let mut $out = $crate::par::chunk_vec(&__range);
            for $i in __range $body
            $out
        });
        $out.extend(__chunks);
    }};
}

/// A chunk's own scratch variable (threaded build, used by `par_for!`).
#[cfg(feature = "threads")]
#[doc(hidden)]
#[macro_export]
macro_rules! par_scratch {
    ($s:ident, $r:ident) => {
        ::core::clone::Clone::clone(&$s)
    };
    ($s:ident, $r:ident, $init:expr) => {
        ($init)($r.start)
    };
}

/// `par_or!(plain, threaded)`: the first expression in the plain build, the
/// second in the threaded one (a stage whose threaded form is a function of
/// this module with the same value).
#[cfg(not(feature = "threads"))]
#[macro_export]
macro_rules! par_or {
    ($plain:expr, $threaded:expr) => {
        $plain
    };
}

/// `par_or!` of the threaded build: see the plain one.
#[cfg(feature = "threads")]
#[macro_export]
macro_rules! par_or {
    ($plain:expr, $threaded:expr) => {
        $threaded
    };
}

#[cfg(feature = "threads")]
pub use threaded::*;

#[cfg(feature = "threads")]
mod threaded {
    use alloc::vec::Vec;
    use core::cell::{Cell, RefCell};
    use core::ops::Range;
    use core::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    use crate::ntt::{self, LdePlan};
    use crate::params::EXT_DEGREE;
    use crate::{Ext, Felt};
    use p01_transcript_v2::{Sha256, StarkTranscript};

    /// Runs the chunks `0..chunks` of one stage, each exactly once, on any
    /// threads, and returns when all have ended: true when every chunk ran to
    /// its end, false when one did not (the stage then runs again on the
    /// calling thread). `p01_par::Pool::executor` is one.
    pub type Executor = Arc<dyn Fn(usize, &(dyn Fn(usize) + Sync)) -> bool + Send + Sync>;

    std::thread_local! {
        /// The executor of the proof in flight on this thread, absent while one of its jobs runs.
        static CURRENT: RefCell<Option<Executor>> = const { RefCell::new(None) };
        /// Stages the executor did not finish and that ran again here.
        static FALLBACKS: Cell<u32> = const { Cell::new(0) };
    }

    /// Puts back what the slot held, also when the scope unwinds.
    struct Restore(Option<Executor>);

    impl Drop for Restore {
        fn drop(&mut self) {
            let old = self.0.take();
            CURRENT.with(|c| *c.borrow_mut() = old);
        }
    }

    /// Run `f` with `exec` as this thread's executor: every parallel stage
    /// that `f` reaches on this thread hands its chunks to it. The slot holds
    /// what it held before when this returns.
    pub fn with_executor<R>(exec: Executor, f: impl FnOnce() -> R) -> R {
        let _restore = Restore(CURRENT.with(|c| c.borrow_mut().replace(exec)));
        f()
    }

    /// True when this thread has an executor now (false inside a chunk).
    pub fn has_executor() -> bool {
        CURRENT.with(|c| c.borrow().is_some())
    }

    /// The number of stages, on this thread since the last call, that the
    /// executor reported unfinished and that then ran again on this thread.
    pub fn take_fallbacks() -> u32 {
        FALLBACKS.with(|f| f.replace(0))
    }

    /// The most chunks a stage is cut into. A constant: the cut never depends
    /// on the witness, the thread count or the device.
    pub const MAX_CHUNKS: usize = 64;

    /// The length of a stage's chunks (the last may be shorter): `n` indices
    /// in at most [`MAX_CHUNKS`] chunks of at least `grain` indices each.
    pub const fn chunk_len(n: usize, grain: usize) -> usize {
        let even = n.div_ceil(MAX_CHUNKS);
        let len = if even > grain { even } else { grain };
        if len == 0 {
            1
        } else {
            len
        }
    }

    /// `task(k)` for every k in `0..chunks`: on this thread's executor, or
    /// here in order when there is none, when this is itself a chunk, or when
    /// the executor reports a chunk lost (then every chunk runs again, so the
    /// tasks must write their outputs whole).
    pub fn run_chunks(chunks: usize, task: &(dyn Fn(usize) + Sync)) {
        // The executor leaves the slot for the time of its job: a parallel
        // stage reached from inside a chunk finds none and runs in place.
        if let Some(exec) = CURRENT.with(|c| c.borrow_mut().take()) {
            let restore = Restore(Some(exec.clone()));
            let done = exec(chunks, task);
            drop(restore);
            if done {
                return;
            }
            FALLBACKS.with(|f| f.set(f.get().saturating_add(1)));
        } else if suite::run(chunks, task) {
            return;
        }
        for k in 0..chunks {
            task(k);
        }
    }

    /// An executor on std threads spawned for each stage and joined before
    /// the stage returns (`std::thread::scope`): `threads` threads in all,
    /// the caller among them, no pool and no unsafe code. For native tools
    /// and tests (a wasm32 build cannot spawn a thread); a task that panics
    /// panics the caller once the stage's threads have ended.
    pub fn scoped_executor(threads: usize) -> Executor {
        Arc::new(move |chunks, task| {
            let next = AtomicUsize::new(0);
            let work = || loop {
                let k = next.fetch_add(1, Ordering::Relaxed);
                if k >= chunks {
                    break;
                }
                task(k);
            };
            std::thread::scope(|s| {
                for _ in 1..threads {
                    s.spawn(work);
                }
                work();
            });
            true
        })
    }

    /// A whole test suite under threads (feature `test-air`, never in a
    /// client or verifier build): with the environment variable
    /// `P01_PAR_TEST_THREADS=N` set, a stage reached on a thread that has no
    /// executor of its own runs on [`scoped_executor`]`(N)`, so every proof
    /// of every test goes through the parallel stages unchanged tests and
    /// all. A chunk never starts threads itself.
    #[cfg(feature = "test-air")]
    mod suite {
        use super::*;

        std::thread_local! {
            static IN_CHUNK: Cell<bool> = const { Cell::new(false) };
        }

        fn executor() -> Option<Executor> {
            static EXEC: std::sync::OnceLock<Option<Executor>> = std::sync::OnceLock::new();
            EXEC.get_or_init(|| {
                let n: usize = std::env::var("P01_PAR_TEST_THREADS").ok()?.parse().ok()?;
                Some(scoped_executor(n))
            })
            .clone()
        }

        pub fn run(chunks: usize, task: &(dyn Fn(usize) + Sync)) -> bool {
            if IN_CHUNK.get() {
                return false;
            }
            let Some(exec) = executor() else { return false };
            exec(chunks, &|k| {
                let was = IN_CHUNK.replace(true);
                task(k);
                IN_CHUNK.set(was);
            })
        }
    }

    #[cfg(not(feature = "test-air"))]
    mod suite {
        /// No suite executor outside `test-air` builds.
        pub fn run(_chunks: usize, _task: &(dyn Fn(usize) + Sync)) -> bool {
            false
        }
    }

    /// The concatenation, in index order, of `chunk(a..b)` over the chunks
    /// `a..b` of `range` (`chunk_len(range.len(), grain)` indices each). Each
    /// call of `chunk` returns the values of its own indices, in order.
    pub fn map_range<U: Send>(range: Range<usize>, grain: usize, chunk: &(dyn Fn(Range<usize>) -> Vec<U> + Sync)) -> Vec<U> {
        let n = range.len();
        let len = chunk_len(n, grain);
        let chunks = n.div_ceil(len);
        if chunks <= 1 {
            return chunk(range);
        }
        let slots: Vec<Mutex<Option<Vec<U>>>> = (0..chunks).map(|_| Mutex::new(None)).collect();
        run_chunks(chunks, &|k| {
            let a = range.start + k * len;
            let b = if range.end - a > len { a + len } else { range.end };
            let values = chunk(a..b);
            *slots[k].lock().unwrap_or_else(|e| e.into_inner()) = Some(values);
        });
        let mut out = Vec::with_capacity(n);
        for slot in slots {
            out.extend(slot.into_inner().unwrap_or_else(|e| e.into_inner()).expect("every chunk of the stage ran"));
        }
        assert!(out.len() == n, "a chunk returned other than one value per index");
        out
    }

    /// `f(i)` for every i of `range`, in order (one chunk of `par_map!`).
    pub fn each<U>(range: Range<usize>, f: impl FnMut(usize) -> U) -> Vec<U> {
        range.map(f).collect()
    }

    /// `f(x)` for every x of `xs`, in order (one chunk of `par_map_slice!`).
    pub fn each_ref<T, U>(xs: &[T], f: impl FnMut(&T) -> U) -> Vec<U> {
        xs.iter().map(f).collect()
    }

    /// An empty `Vec` with room for one value per index of `range` (one
    /// chunk's `out` in `par_for!`).
    pub fn chunk_vec<U>(range: &Range<usize>) -> Vec<U> {
        Vec::with_capacity(range.len())
    }

    /// `ntt::coset_interpolate_ext`, its four coordinates in parallel: the
    /// same split, the same transform per coordinate, the same join.
    pub fn coset_interpolate_ext(evals: &[Ext], shift: Felt) -> Vec<Ext> {
        let parts = ntt::split_ext(evals);
        join4(map_range(0..EXT_DEGREE, 1, &|r| each(r, |k| ntt::coset_interpolate(&parts[k], shift))))
    }

    /// `LdePlan::evaluate_ext`, its four coordinates in parallel. The
    /// transform is F_p-linear, so it acts on each coordinate of the F_p^4
    /// coefficients as `LdePlan::evaluate` acts on a base vector: the same
    /// field elements (`tests/par.rs` holds the two to each other).
    pub fn evaluate_ext(plan: &LdePlan, coeffs: &[Ext]) -> Vec<Ext> {
        let parts = ntt::split_ext(coeffs);
        join4(map_range(0..EXT_DEGREE, 1, &|r| each(r, |k| plan.evaluate(&parts[k]))))
    }

    fn join4(parts: Vec<Vec<Felt>>) -> Vec<Ext> {
        let parts: [Vec<Felt>; EXT_DEGREE] = parts.try_into().expect("one vector per coordinate");
        ntt::join_ext(&parts)
    }

    /// `ntt::batch_inverse_ext`, chunk by chunk: an inverse is unique, so
    /// every value is the sequential one; `None` if any input is zero.
    pub fn batch_inverse_ext(v: &[Ext]) -> Option<Vec<Ext>> {
        let zero = AtomicBool::new(false);
        let out = map_range(0..v.len(), 256, &|r| match ntt::batch_inverse_ext(&v[r.clone()]) {
            Some(inv) => inv,
            None => {
                zero.store(true, Ordering::Relaxed);
                alloc::vec![Ext::ZERO; r.len()]
            }
        });
        (!zero.load(Ordering::Relaxed)).then_some(out)
    }

    /// Nonces per chunk of the grinding search.
    pub const GRIND_CHUNK: u64 = 1 << 10;

    /// The smallest nonce that `ok` accepts, searched round by round: a round
    /// is [`MAX_CHUNKS`] chunks of [`GRIND_CHUNK`] consecutive nonces, and the
    /// search moves to the next round only when a whole round holds none. In
    /// a round every chunk scans upward and stops at its first accepted
    /// nonce, or once it passes an accepted nonce another chunk has found; a
    /// chunk below that nonce is scanned whole. So the answer is the one of a
    /// scan from 0, whatever thread ran which chunk. `None` when no u64 nonce
    /// is accepted.
    pub fn smallest(ok: &(dyn Fn(u64) -> bool + Sync)) -> Option<u64> {
        let round = MAX_CHUNKS as u64 * GRIND_CHUNK;
        let mut base: u64 = 0;
        loop {
            let found = AtomicBool::new(false);
            let best = AtomicU64::new(u64::MAX);
            run_chunks(MAX_CHUNKS, &|k| {
                // No overflow: the last round starts at 2^64 - round.
                let first = base + k as u64 * GRIND_CHUNK;
                for nonce in first..=first + (GRIND_CHUNK - 1) {
                    if nonce > best.load(Ordering::Relaxed) {
                        return;
                    }
                    if ok(nonce) {
                        best.fetch_min(nonce, Ordering::Relaxed);
                        found.store(true, Ordering::Relaxed);
                        return;
                    }
                }
            });
            if found.load(Ordering::Relaxed) {
                return Some(best.load(Ordering::Relaxed));
            }
            base = base.checked_add(round)?;
        }
    }

    /// `StarkTranscript::grind` with the search of [`smallest`]: the same
    /// nonce, absorbed by the transcript's own `verify_pow`.
    pub fn grind<H: Sha256>(ts: &mut StarkTranscript<H>) -> Result<u64, p01_transcript_v2::Error> {
        ts.grind_by(smallest)
    }
}
