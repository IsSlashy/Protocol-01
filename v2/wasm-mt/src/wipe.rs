//! What the threaded blob wipes, and how (founder decision D22; the web
//! lane's requirement, reports/run2-threads.md 14.3).
//!
//! - The heap, every thread: [`ZeroOnFree`], the blob's global allocator,
//!   zeroes every block when it is freed, before the system allocator takes
//!   it back. The witness bytes the JS glue copied in, the decoded witness,
//!   the trace, the mask rows, the LDE, the composition, the chunks, the
//!   trees, the leaf buffers of every chunk on every thread and the proof
//!   buffer are heap blocks, freed when the proof returns or is refused.
//! - The stacks: [`stack`] zeroes [`STACK_WIPE`] bytes below its caller's
//!   frame. The proving thread calls it after every proof; a pool thread
//!   calls it each time it leaves a job, before that job's caller goes on.
//! - The OS source's JS scratch: [`os_scratch`].
//!
//! Not reached from here: a WebAssembly local or operand lives in the
//! engine, not in the linear memory, and no program can wipe it; a block is
//! not zeroed where the allocator then writes its own free-list words (the
//! first bytes of a freed block); and nothing runs after a trap
//! (`panic = "abort"`), which is why the loader zero-fills the whole memory
//! when it drops the build.

use core::alloc::{GlobalAlloc, Layout};
use core::sync::atomic::{compiler_fence, Ordering};
use std::alloc::System;

/// The system allocator, with every freed block zeroed first.
pub struct ZeroOnFree;

// SAFETY: every call goes to the system allocator with the layout it was
// given. `dealloc` writes zeros over the block it is handed, valid for
// `layout.size()` bytes until it is passed on. `realloc` never asks the
// system allocator to move a block (it would free the old one unwiped): it
// allocates the new block, copies the common prefix and frees the old block
// through `dealloc`.
#[allow(unsafe_code)]
unsafe impl GlobalAlloc for ZeroOnFree {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        unsafe { System.alloc(layout) }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        unsafe { System.alloc_zeroed(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { core::ptr::write_bytes(ptr, 0, layout.size()) };
        compiler_fence(Ordering::SeqCst);
        unsafe { System.dealloc(ptr, layout) }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        // SAFETY: the caller guarantees that `new_size`, rounded up to the alignment, fits an isize.
        let new_layout = unsafe { Layout::from_size_align_unchecked(new_size, layout.align()) };
        let new = unsafe { self.alloc(new_layout) };
        if !new.is_null() {
            let keep = if layout.size() < new_size { layout.size() } else { new_size };
            unsafe { core::ptr::copy_nonoverlapping(ptr, new, keep) };
            unsafe { self.dealloc(ptr, layout) };
        }
        new
    }
}

/// Bytes of stack that [`stack`] zeroes below its caller. The prover's
/// deepest frame chain is measured by the lane's probe and must stay well
/// under it; a thread's stack (1 MiB: the linker's for the proving thread,
/// the loader's for a pool thread) must hold it at the shallow depth it is
/// called from.
pub const STACK_WIPE: usize = 256 * 1024;

/// Zero [`STACK_WIPE`] bytes of the calling thread's stack below the
/// caller's frame: what the frames of earlier calls left there. Never
/// inlined, so the bytes are below the caller, not inside its frame.
#[inline(never)]
#[allow(unsafe_code)]
pub fn stack() {
    let mut buf = core::mem::MaybeUninit::<[u8; STACK_WIPE]>::uninit();
    // SAFETY: `buf` is valid for STACK_WIPE bytes, and any byte value is a valid u8.
    unsafe { core::ptr::write_bytes(buf.as_mut_ptr().cast::<u8>(), 0, STACK_WIPE) };
    core::hint::black_box(&mut buf);
    compiler_fence(Ordering::SeqCst);
}

/// Zeros over `buf` that the optimizer keeps.
pub fn bytes(buf: &mut [u8]) {
    buf.fill(0);
    core::hint::black_box(&mut *buf);
    compiler_fence(Ordering::SeqCst);
}

/// getrandom's Web path draws through a 256-byte JS buffer, one per thread,
/// which keeps the last bytes drawn (after a proof: the leaf-salt seed, and
/// before it the last chunk-randomizer bytes). JS memory cannot be wiped
/// from here, so 256 fresh bytes that nobody uses are drawn over it. A
/// source that fails here has nothing left to overwrite with; the proof it
/// follows was already made or refused.
pub fn os_scratch() {
    let mut b = [0u8; 256];
    let _ = getrandom::getrandom(&mut b);
    bytes(&mut b);
}
