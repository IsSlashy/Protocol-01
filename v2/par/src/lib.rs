//! `p01-par`: a fork-join pool of persistent threads for the threaded build of
//! the v2 prover (founder decision D22). No dependency.
//!
//! What it does: [`Pool::run`] hands the chunk indices `0..chunks` of one job
//! to the threads of the pool and to its own caller, each index to exactly
//! one of them, and returns when every chunk has ended. Which thread runs
//! which chunk is not fixed; a task must therefore write only what belongs to
//! its chunk, and then the result does not depend on the threads. The prover
//! side of that rule is `p01_compact_v2::par`.
//!
//! Where the threads come from: the pool starts none. A thread joins by
//! calling [`Pool::worker_main`], which returns at [`Pool::shutdown`]. On
//! wasm32 the embedder starts one Web Worker per thread on the module's
//! shared memory and each calls it (std cannot spawn a thread there); natively
//! [`Threads`] spawns them.
//!
//! Failure, by design never a hang and never a use after free:
//! - a task that panics (native, unwinding) loses its chunk: the thread goes
//!   on, the job ends, `run` returns false;
//! - a thread that dies inside the pool (wasm32 with `panic = "abort"`: a trap
//!   ends the thread's call and nothing unwinds) is reported by the embedder
//!   with [`Pool::worker_died`], from that thread: its chunk is lost, the job
//!   ends on the other threads, `run` returns false;
//! - `run` returning false means some chunk did not run to its end. The
//!   caller must then treat every output of the job as unwritten.
//!
//! One `unsafe` expression: the lifetime of the job's task is erased while the
//! job is in flight ([`erase`]). [`Pool::worker_died`] is an `unsafe fn`
//! because that erasure rests on its contract.
#![deny(unsafe_code)]

use std::cell::Cell;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

/// A job's task: called once per chunk index, on any thread.
pub type Task<'a> = &'a (dyn Fn(usize) + Sync);

/// What every worker runs when it leaves a job in which it ran a chunk,
/// before the job's `run` returns (the threaded blob wipes the thread's stack
/// there).
pub type AfterJob = Arc<dyn Fn() + Send + Sync>;

/// [`Pool::run`] as a shareable function object: the executor type of
/// `p01_compact_v2::par`, spelled out here so that neither crate depends on
/// the other.
pub type Executor = Arc<dyn Fn(usize, &(dyn Fn(usize) + Sync)) -> bool + Send + Sync>;

thread_local! {
    /// This thread is a worker inside a job (from its first claim to the end of its after-job hook).
    static IN_JOB: Cell<bool> = const { Cell::new(false) };
    /// This thread is a worker inside a task call.
    static IN_TASK: Cell<bool> = const { Cell::new(false) };
    /// This thread is inside `Pool::run` as the caller.
    static IN_RUN: Cell<bool> = const { Cell::new(false) };
    /// This thread is counted in `State::joined`.
    static JOINED: Cell<bool> = const { Cell::new(false) };
}

struct State {
    /// The task of the job in flight; `None` between jobs.
    task: Option<Task<'static>>,
    /// Chunks of the job in flight.
    chunks: usize,
    /// The next chunk nobody has claimed.
    next: usize,
    /// Chunks claimed and still running on a live thread.
    running: usize,
    /// Workers inside the job: each has claimed a chunk and has not yet ended its after-job hook.
    inside: usize,
    /// Chunks of the job in flight that did not run to their end.
    lost: usize,
    /// Workers that called `worker_main` and have not returned from it or died.
    joined: usize,
    /// Threads reported by `worker_died`.
    dead: usize,
    shutdown: bool,
}

struct Inner {
    state: Mutex<State>,
    /// A job was published, or the pool shuts down: workers wait here.
    work: Condvar,
    /// A worker left a job, joined, left or died: `run` and `wait_joined` wait here.
    idle: Condvar,
    /// One job at a time.
    gate: Mutex<()>,
    after_job: Option<AfterJob>,
    /// Chunks run by workers (not by callers) since the pool was made.
    by_workers: AtomicU64,
}

impl Inner {
    /// The pool's own critical sections cannot panic, so a poisoned lock
    /// carries a consistent state; the pool goes on with it.
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// The task with its lifetime erased, for the time of one job.
///
/// SAFETY of the one call site ([`Pool::run`]): the erased reference lives in
/// `State::task` only. A thread copies it only under the state lock, while it
/// is `Some`, after counting itself in `State::inside` (a worker) or while it
/// is the caller of that `run`. `run` sets it back to `None` under the same
/// lock, and returns, only when its own chunks have ended and `inside` is
/// zero; neither `run` nor a worker unwinds past a task call (both catch it).
/// So no live thread holds or calls the reference once `run` has returned. A
/// thread counted in `inside` leaves the count in two ways only: it ends its
/// job normally, or it has died and said so with [`Pool::worker_died`], whose
/// contract is that it never runs code of this pool again.
#[allow(unsafe_code)]
fn erase<'a>(task: Task<'a>) -> Task<'static> {
    // SAFETY: see above; the two types differ in lifetimes only.
    unsafe { core::mem::transmute::<Task<'a>, Task<'static>>(task) }
}

/// A handle on the pool; clones share it.
#[derive(Clone)]
pub struct Pool {
    inner: Arc<Inner>,
}

impl Default for Pool {
    fn default() -> Self {
        Pool::new()
    }
}

impl Pool {
    /// A pool with no worker yet: `run` then runs every chunk on its caller.
    pub fn new() -> Pool {
        Pool::build(None)
    }

    /// [`Pool::new`] with a hook that every worker runs when it leaves a job
    /// in which it ran at least one chunk, before that job's `run` returns.
    pub fn with_after_job(hook: AfterJob) -> Pool {
        Pool::build(Some(hook))
    }

    fn build(after_job: Option<AfterJob>) -> Pool {
        Pool {
            inner: Arc::new(Inner {
                state: Mutex::new(State {
                    task: None,
                    chunks: 0,
                    next: 0,
                    running: 0,
                    inside: 0,
                    lost: 0,
                    joined: 0,
                    dead: 0,
                    shutdown: false,
                }),
                work: Condvar::new(),
                idle: Condvar::new(),
                gate: Mutex::new(()),
                after_job,
                by_workers: AtomicU64::new(0),
            }),
        }
    }

    /// A worker thread's whole life in the pool: join, run chunks of the jobs
    /// that come, return at [`Pool::shutdown`]. A panic in a task is caught
    /// here and loses that chunk; the thread goes on. Once shutdown is set it
    /// claims no chunk: it ends the one it holds and leaves.
    pub fn worker_main(&self) {
        let inner = &*self.inner;
        let mut s = inner.lock();
        s.joined += 1;
        JOINED.set(true);
        inner.idle.notify_all();
        loop {
            while !s.shutdown && !(s.task.is_some() && s.next < s.chunks) {
                s = inner.work.wait(s).unwrap_or_else(|e| e.into_inner());
            }
            if s.shutdown {
                break;
            }
            s.inside += 1;
            IN_JOB.set(true);
            loop {
                let task = match s.task {
                    Some(t) if !s.shutdown && s.next < s.chunks => t,
                    _ => break,
                };
                let k = s.next;
                s.next += 1;
                s.running += 1;
                drop(s);
                IN_TASK.set(true);
                let ended = catch_unwind(AssertUnwindSafe(|| task(k))).is_ok();
                IN_TASK.set(false);
                inner.by_workers.fetch_add(1, Ordering::Relaxed);
                s = inner.lock();
                s.running -= 1;
                if !ended {
                    s.lost += 1;
                }
            }
            drop(s);
            if let Some(hook) = &inner.after_job {
                // A hook that panics must not take the thread out of the count.
                let _ = catch_unwind(AssertUnwindSafe(|| hook()));
            }
            s = inner.lock();
            s.inside -= 1;
            IN_JOB.set(false);
            inner.idle.notify_all();
        }
        s.joined -= 1;
        JOINED.set(false);
        inner.idle.notify_all();
    }

    /// Run `task(k)` for every k in `0..chunks`, each on one thread of the
    /// pool or on the caller, and return when all have ended and every worker
    /// that took part has run the after-job hook. True when every chunk ran
    /// to its end; false when at least one did not (its task panicked, or its
    /// thread died): the caller must then treat the job's outputs as
    /// unwritten.
    ///
    /// One job at a time: a second caller waits. A call from inside a task of
    /// this thread's own job (the caller's chunks, or a worker's) runs its
    /// chunks here, in order, without the pool.
    pub fn run(&self, chunks: usize, task: &(dyn Fn(usize) + Sync)) -> bool {
        if chunks == 0 {
            return true;
        }
        if IN_RUN.get() || IN_JOB.get() {
            return (0..chunks).fold(true, |ok, k| catch_unwind(AssertUnwindSafe(|| task(k))).is_ok() && ok);
        }
        let inner = &*self.inner;
        let _one = inner.gate.lock().unwrap_or_else(|e| e.into_inner());
        IN_RUN.set(true);
        let mut s = inner.lock();
        s.task = Some(erase(task));
        s.chunks = chunks;
        s.next = 0;
        s.lost = 0;
        inner.work.notify_all();
        while s.next < s.chunks {
            let k = s.next;
            s.next += 1;
            s.running += 1;
            drop(s);
            let ended = catch_unwind(AssertUnwindSafe(|| task(k))).is_ok();
            s = inner.lock();
            s.running -= 1;
            if !ended {
                s.lost += 1;
            }
        }
        while s.running > 0 || s.inside > 0 {
            s = inner.idle.wait(s).unwrap_or_else(|e| e.into_inner());
        }
        s.task = None;
        let ok = s.lost == 0;
        drop(s);
        IN_RUN.set(false);
        ok
    }

    /// [`Pool::run`] of this pool as a function object.
    pub fn executor(&self) -> Executor {
        let pool = self.clone();
        Arc::new(move |chunks, task| pool.run(chunks, task))
    }

    /// The embedder's report that the calling thread died inside
    /// [`Pool::worker_main`]: on wasm32 with `panic = "abort"`, a trap ended
    /// the thread's call and nothing unwound. Called from that same thread
    /// (its thread-locals say where it was): the chunk it was running is
    /// lost, it leaves the job's count, and the job's `run` can end.
    ///
    /// # Safety
    /// The calling thread must never again run code of this pool or of the
    /// task it was in: no later `worker_main`, no return into the abandoned
    /// call. It must be the thread whose call was abandoned, not another one
    /// speaking for it, and not a call made from inside a task.
    #[allow(unsafe_code)]
    pub unsafe fn worker_died(&self) {
        let inner = &*self.inner;
        let mut s = inner.lock();
        if IN_TASK.replace(false) {
            s.running -= 1;
            s.lost += 1;
        }
        if IN_JOB.replace(false) {
            s.inside -= 1;
        }
        if JOINED.replace(false) {
            s.joined -= 1;
        }
        s.dead += 1;
        inner.idle.notify_all();
    }

    /// End every worker's `worker_main`. From now on no worker claims a
    /// chunk: one inside a job runs the chunk it holds to its end and leaves
    /// (in a browser `Worker.terminate()` does not wait for the worker, so
    /// the loader must not find it taking up new work). A job in flight still
    /// ends: its caller runs what the workers leave.
    pub fn shutdown(&self) {
        let inner = &*self.inner;
        inner.lock().shutdown = true;
        inner.work.notify_all();
    }

    /// Block until `workers` workers have joined (or died).
    pub fn wait_joined(&self, workers: usize) {
        let inner = &*self.inner;
        let mut s = inner.lock();
        while s.joined + s.dead < workers {
            s = inner.idle.wait(s).unwrap_or_else(|e| e.into_inner());
        }
    }

    /// Workers in the pool now.
    pub fn joined(&self) -> usize {
        self.inner.lock().joined
    }

    /// Threads reported dead since the pool was made.
    pub fn dead(&self) -> usize {
        self.inner.lock().dead
    }

    /// Chunks that workers (not callers) have run since the pool was made.
    pub fn chunks_by_workers(&self) -> u64 {
        self.inner.by_workers.load(Ordering::Relaxed)
    }
}

/// A pool with its own std threads (native builds: tests, tools). Dropping it
/// shuts the pool down and joins the threads.
pub struct Threads {
    pool: Pool,
    handles: Vec<std::thread::JoinHandle<()>>,
}

impl Threads {
    /// `threads` threads in all: the caller of `run` and `threads - 1`
    /// workers, all joined when this returns. `threads` of 0 counts as 1.
    pub fn new(threads: usize) -> std::io::Result<Threads> {
        Threads::start(Pool::new(), threads)
    }

    /// [`Threads::new`] on a pool made by the caller (for an after-job hook).
    pub fn start(pool: Pool, threads: usize) -> std::io::Result<Threads> {
        let workers = threads.max(1) - 1;
        let mut t = Threads { pool, handles: Vec::with_capacity(workers) };
        for i in 0..workers {
            let p = t.pool.clone();
            // On an error the handles made so far are joined by Drop.
            t.handles.push(std::thread::Builder::new().name(format!("p01-par-{i}")).spawn(move || p.worker_main())?);
        }
        t.pool.wait_joined(workers);
        Ok(t)
    }

    pub fn pool(&self) -> &Pool {
        &self.pool
    }
}

impl Drop for Threads {
    fn drop(&mut self) {
        self.pool.shutdown();
        for h in self.handles.drain(..) {
            let _ = h.join();
        }
    }
}
