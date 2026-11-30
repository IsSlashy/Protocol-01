//! What the single-thread blob wipes, and how (scope item A6, 2026-11-28).
//!
//! The measurement of 2026-11-27 found 191 of 191 windows of the payment
//! witness in this blob's memory after one proof: the blob wiped only the OS
//! source's buffer (`wipe` in lib.rs). The threaded blob already wiped the
//! rest (v2/wasm-mt/src/wipe.rs); this module does the same for one thread:
//!
//! - The heap: [`ZeroOnFree`], the blob's global allocator on wasm32, zeroes
//!   every block when it is freed, before the system allocator takes it back.
//!   The bytes the JS glue copied in (the witness, the keys, the note
//!   fields), the decoded witness, the trace, the mask rows, the LDE, the
//!   composition, the trees and the proof buffer are heap blocks, freed when
//!   the export returns, proved or refused. Not installed with the feature
//!   `lib-only` (the threaded crate installs its own), nor in native builds
//!   (the unit tests have their own).
//! - The stack: [`sealed`] runs an export's work in frames below its own and
//!   then zeroes [`STACK_WIPE`] bytes below its frame, where that work's
//!   frames were. Every export that takes the caller's data runs through it,
//!   except the verifier's (`vjs_verify`, `vjs_digest`: a proof and its
//!   public statement).
//! - The OS source's JS scratch: [`os_scratch`], after a proof.
//!
//! Not reached from here: a WebAssembly local or operand lives in the
//! engine, not in the linear memory, and no program can wipe it; a block is
//! not zeroed where the allocator then writes its own free-list words (the
//! first bytes of a freed block); the caller's own copies in JavaScript; and
//! nothing runs after a trap (`panic = "abort"`): the page then drops the
//! instance.

use core::alloc::{GlobalAlloc, Layout};
use core::sync::atomic::{compiler_fence, Ordering};

/// The allocator `A`, with every freed block zeroed first.
pub struct ZeroOnFree<A>(pub A);

// SAFETY: every call goes to `A` with the layout it was given. `dealloc`
// writes zeros over the block it is handed, valid for `layout.size()` bytes
// until it is passed on. `realloc` never asks `A` to move a block (it would
// free the old one unwiped): it allocates the new block, copies the common
// prefix and frees the old block through `dealloc`.
#[allow(unsafe_code)]
unsafe impl<A: GlobalAlloc> GlobalAlloc for ZeroOnFree<A> {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        unsafe { self.0.alloc(layout) }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        unsafe { self.0.alloc_zeroed(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { core::ptr::write_bytes(ptr, 0, layout.size()) };
        // The zeros are used: no optimizer may drop them as stores before a free.
        core::hint::black_box(ptr);
        compiler_fence(Ordering::SeqCst);
        unsafe { self.0.dealloc(ptr, layout) }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        // SAFETY: the caller guarantees that `new_size`, rounded up to the alignment, fits an isize.
        let new_layout = unsafe { Layout::from_size_align_unchecked(new_size, layout.align()) };
        let new = unsafe { self.alloc(new_layout) };
        if !new.is_null() {
            unsafe { core::ptr::copy_nonoverlapping(ptr, new, layout.size().min(new_size)) };
            unsafe { self.dealloc(ptr, layout) };
        }
        new
    }
}

/// The single-thread blob's allocator (wasm32, no `lib-only`).
#[cfg(all(target_arch = "wasm32", not(feature = "lib-only")))]
#[global_allocator]
static ALLOC: ZeroOnFree<std::alloc::System> = ZeroOnFree(std::alloc::System);

/// Bytes of stack that [`stack`] zeroes below its caller. One proof on one
/// thread reaches 47,052 bytes below the export (the lane's probe, 2026-11-28);
/// the blob's stack is 1 MiB, and [`sealed`] runs at a shallow depth.
pub const STACK_WIPE: usize = 256 * 1024;

/// Zero [`STACK_WIPE`] bytes of the stack below the caller's frame: what
/// the frames of earlier calls left there. Never inlined, so the bytes are
/// below the caller, not inside its frame.
#[inline(never)]
#[allow(unsafe_code)]
pub fn stack() {
    let mut buf = core::mem::MaybeUninit::<[u8; STACK_WIPE]>::uninit();
    // SAFETY: `buf` is valid for STACK_WIPE bytes, and any byte value is a valid u8.
    unsafe { core::ptr::write_bytes(buf.as_mut_ptr().cast::<u8>(), 0, STACK_WIPE) };
    core::hint::black_box(&mut buf);
    compiler_fence(Ordering::SeqCst);
}

/// Run `work` in frames below this one, then [`stack`]: whatever `work`
/// left on the stack, proved or refused, is zeroed before the export
/// returns. This frame holds only `work`'s result.
#[inline(never)]
pub fn sealed<T>(work: impl FnOnce() -> T) -> T {
    let r = below(work);
    stack();
    r
}

/// `work`'s frames, below the frame of [`sealed`]: never inlined into it.
#[inline(never)]
fn below<T>(work: impl FnOnce() -> T) -> T {
    work()
}

/// Zeros over `buf` that the optimizer keeps.
pub fn bytes(buf: &mut [u8]) {
    buf.fill(0);
    core::hint::black_box(&mut *buf);
    compiler_fence(Ordering::SeqCst);
}

/// getrandom's Web path draws through a 256-byte JS buffer, which keeps the
/// last bytes drawn (after a proof: the leaf-salt seed, and before it the
/// last chunk-randomizer bytes). JS memory cannot be wiped from here, so 256
/// fresh bytes that nobody uses are drawn over it. A source that fails here
/// has nothing left to overwrite with; the proof it follows was already made
/// or refused.
pub fn os_scratch() {
    let mut b = [0u8; 256];
    let _ = getrandom::getrandom(&mut b);
    bytes(&mut b);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::alloc::System;
    use std::cell::RefCell;

    /// An allocator that records, for every block it is asked to free, whether
    /// any byte of it was not zero, and that is never asked to move a block.
    #[derive(Default)]
    struct Recorder {
        freed: RefCell<Vec<(usize, usize)>>,
        reallocs: RefCell<usize>,
    }

    // SAFETY: every call goes to the system allocator unchanged; `dealloc`
    // reads the block it is handed, valid for `l.size()` bytes until it is
    // passed on. Used by one thread only (the test's).
    #[allow(unsafe_code)]
    unsafe impl GlobalAlloc for Recorder {
        unsafe fn alloc(&self, l: Layout) -> *mut u8 {
            unsafe { System.alloc(l) }
        }
        unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
            let left = unsafe { core::slice::from_raw_parts(p, l.size()) }.iter().filter(|&&b| b != 0).count();
            self.freed.borrow_mut().push((l.size(), left));
            unsafe { System.dealloc(p, l) }
        }
        unsafe fn realloc(&self, p: *mut u8, l: Layout, n: usize) -> *mut u8 {
            *self.reallocs.borrow_mut() += 1;
            unsafe { System.realloc(p, l, n) }
        }
    }

    #[test]
    #[allow(unsafe_code)]
    fn a_freed_block_reaches_the_allocator_all_zero() {
        let z = ZeroOnFree(Recorder::default());
        for size in [1usize, 7, 64, 2_696, 1 << 20] {
            let l = Layout::from_size_align(size, 8).unwrap();
            let p = unsafe { z.alloc(l) };
            assert!(!p.is_null());
            // No zero byte before the free, so a byte the wipe misses shows.
            for i in 0..size {
                unsafe { *p.add(i) = (i % 255) as u8 + 1 };
            }
            unsafe { z.dealloc(p, l) };
        }
        assert_eq!(*z.0.freed.borrow(), vec![(1, 0), (7, 0), (64, 0), (2_696, 0), (1 << 20, 0)]);
    }

    #[test]
    #[allow(unsafe_code)]
    fn realloc_keeps_the_prefix_and_frees_the_old_block_zeroed() {
        for (from, to) in [(16usize, 4_096usize), (4_096, 16), (100, 100)] {
            let z = ZeroOnFree(Recorder::default());
            let l = Layout::from_size_align(from, 8).unwrap();
            let p = unsafe { z.alloc(l) };
            for i in 0..from {
                unsafe { *p.add(i) = (i % 255) as u8 + 1 };
            }
            let q = unsafe { z.realloc(p, l, to) };
            assert!(!q.is_null());
            for i in 0..from.min(to) {
                assert_eq!(unsafe { *q.add(i) }, (i % 255) as u8 + 1, "{from} -> {to}: byte {i} kept");
            }
            assert_eq!(*z.0.reallocs.borrow(), 0, "{from} -> {to}: the inner allocator never moves a block");
            assert_eq!(*z.0.freed.borrow(), vec![(from, 0)], "{from} -> {to}: the old block is freed, all zero");
            unsafe { z.dealloc(q, Layout::from_size_align(to, 8).unwrap()) };
        }
    }

    #[test]
    #[allow(unsafe_code)]
    fn alloc_zeroed_is_zero() {
        let z = ZeroOnFree(Recorder::default());
        let l = Layout::from_size_align(4_096, 8).unwrap();
        let p = unsafe { z.alloc_zeroed(l) };
        assert!(unsafe { core::slice::from_raw_parts(p, 4_096) }.iter().all(|&b| b == 0));
        unsafe { z.dealloc(p, l) };
    }

    #[test]
    fn sealed_returns_the_work_and_the_stack_wipe_runs() {
        assert_eq!(sealed(|| 41 + 1), 42);
        let r: Result<Vec<u8>, String> = sealed(|| Err("refused".into()));
        assert_eq!(r, Err("refused".to_string()));
        stack();
        let mut b = [7u8; 300];
        bytes(&mut b);
        assert!(b.iter().all(|&x| x == 0));
    }
}
