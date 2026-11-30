//! The pool's contract (founder decision D22): every chunk of a job runs
//! exactly once, on the pool's threads and its caller; `run` returns only
//! when all of them have ended; a lost chunk makes it return false, never
//! hang; nothing borrowed by a task is touched after `run` has returned.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Barrier, Mutex};
use std::time::Duration;

use p01_par::{Pool, Threads};

const THREADS: [usize; 4] = [1, 2, 4, 8];

#[test]
fn every_chunk_runs_exactly_once() {
    for threads in THREADS {
        let t = Threads::new(threads).unwrap();
        for chunks in [0usize, 1, 2, 7, 64, 1_000] {
            let hits: Vec<AtomicUsize> = (0..chunks).map(|_| AtomicUsize::new(0)).collect();
            assert!(t.pool().run(chunks, &|k| {
                hits[k].fetch_add(1, Ordering::Relaxed);
            }));
            assert!(hits.iter().all(|h| h.load(Ordering::Relaxed) == 1), "{threads} threads, {chunks} chunks");
        }
    }
}

#[test]
fn the_threads_of_the_pool_run_at_the_same_time() {
    for threads in [2usize, 4, 8] {
        let t = Threads::new(threads).unwrap();
        assert_eq!(t.pool().joined(), threads - 1);
        // Every chunk waits for `threads` chunks to be inside at once: the job
        // ends only if that many threads run it together.
        let barrier = Barrier::new(threads);
        let ids = Mutex::new(HashSet::new());
        assert!(t.pool().run(threads, &|_| {
            barrier.wait();
            ids.lock().unwrap().insert(std::thread::current().id());
        }));
        assert_eq!(ids.lock().unwrap().len(), threads, "{threads} distinct threads");
        assert_eq!(t.pool().chunks_by_workers(), threads as u64 - 1, "the caller ran one chunk");
    }
}

#[test]
fn a_pool_without_workers_runs_every_chunk_on_its_caller_in_order() {
    let pool = Pool::new();
    let me = std::thread::current().id();
    let order = Mutex::new(Vec::new());
    assert!(pool.run(5, &|k| {
        assert_eq!(std::thread::current().id(), me);
        order.lock().unwrap().push(k);
    }));
    assert_eq!(*order.lock().unwrap(), [0, 1, 2, 3, 4]);
    assert_eq!(pool.chunks_by_workers(), 0);
}

#[test]
fn a_task_borrows_from_its_caller_and_the_result_does_not_depend_on_the_threads() {
    let input: Vec<u64> = (0..10_000).collect();
    let want: Vec<u64> = input.iter().map(|x| x * x + 1).collect();
    for threads in THREADS {
        let t = Threads::new(threads).unwrap();
        for chunks in [1usize, 3, 64, 333] {
            let len = input.len().div_ceil(chunks);
            let slots: Vec<Mutex<Vec<u64>>> = (0..chunks).map(|_| Mutex::new(Vec::new())).collect();
            assert!(t.pool().run(chunks, &|k| {
                let a = (k * len).min(input.len());
                let b = ((k + 1) * len).min(input.len());
                *slots[k].lock().unwrap() = input[a..b].iter().map(|x| x * x + 1).collect();
            }));
            let got: Vec<u64> = slots.into_iter().flat_map(|s| s.into_inner().unwrap()).collect();
            assert_eq!(got, want, "{threads} threads, {chunks} chunks");
        }
    }
}

#[test]
fn a_task_that_panics_loses_its_chunk_and_the_pool_goes_on() {
    for threads in THREADS {
        let t = Threads::new(threads).unwrap();
        let ran = AtomicUsize::new(0);
        let ok = t.pool().run(64, &|k| {
            if k == 13 {
                panic!("chunk 13 (expected by the test)");
            }
            ran.fetch_add(1, Ordering::Relaxed);
        });
        assert!(!ok, "{threads} threads: a lost chunk is reported");
        assert_eq!(ran.load(Ordering::Relaxed), 63, "every other chunk ran");
        // The pool is whole: the next job runs on every thread.
        assert_eq!(t.pool().joined(), threads - 1);
        let again = AtomicUsize::new(0);
        assert!(t.pool().run(64, &|_| {
            again.fetch_add(1, Ordering::Relaxed);
        }));
        assert_eq!(again.load(Ordering::Relaxed), 64);
    }
}

/// The same on a worker's chunk for certain (every thread is inside the job before a worker panics).
#[test]
fn a_task_that_panics_on_a_worker_loses_its_chunk_too() {
    for threads in [2usize, 4, 8] {
        let t = Threads::new(threads).unwrap();
        let me = std::thread::current().id();
        let armed = AtomicBool::new(true);
        let barrier = Barrier::new(threads);
        let ran = AtomicUsize::new(0);
        let ok = t.pool().run(threads + 16, &|k| {
            if k < threads {
                barrier.wait();
            }
            if std::thread::current().id() != me && armed.swap(false, Ordering::SeqCst) {
                panic!("a worker's chunk (expected by the test)");
            }
            ran.fetch_add(1, Ordering::Relaxed);
        });
        assert!(!ok, "{threads} threads: the worker's lost chunk is reported");
        assert_eq!(ran.load(Ordering::Relaxed), threads + 15);
        assert_eq!(t.pool().joined(), threads - 1, "the worker goes on");
    }
}

#[test]
fn the_after_job_hook_runs_on_every_worker_that_took_part_before_run_returns() {
    for threads in [2usize, 4, 8] {
        let hooks = Arc::new(AtomicUsize::new(0));
        let h = hooks.clone();
        let pool = Pool::with_after_job(Arc::new(move || {
            // Slow on purpose: `run` must wait for it.
            std::thread::sleep(Duration::from_millis(20));
            h.fetch_add(1, Ordering::SeqCst);
        }));
        let t = Threads::start(pool, threads).unwrap();
        let barrier = Barrier::new(threads);
        let workers = Mutex::new(HashSet::new());
        let me = std::thread::current().id();
        assert!(t.pool().run(threads, &|_| {
            barrier.wait();
            if std::thread::current().id() != me {
                workers.lock().unwrap().insert(std::thread::current().id());
            }
        }));
        assert_eq!(workers.lock().unwrap().len(), threads - 1);
        assert_eq!(hooks.load(Ordering::SeqCst), threads - 1, "{threads} threads: one hook per worker, all done");
        // A job the caller runs alone calls no hook.
        hooks.store(0, Ordering::SeqCst);
        let alone = Pool::with_after_job(Arc::new(|| panic!("no worker took part")));
        assert!(alone.run(4, &|_| {}));
        assert_eq!(hooks.load(Ordering::SeqCst), 0);
    }
}

#[test]
fn a_hook_that_panics_does_not_hang_the_job() {
    let pool = Pool::with_after_job(Arc::new(|| panic!("hook (expected by the test)")));
    let t = Threads::start(pool, 4).unwrap();
    let barrier = Barrier::new(4);
    assert!(t.pool().run(4, &|_| {
        barrier.wait();
    }));
    assert!(t.pool().run(4, &|_| {
        barrier.wait();
    }));
}

#[test]
fn a_job_started_from_inside_a_task_runs_in_place() {
    let t = Threads::new(4).unwrap();
    let total = AtomicUsize::new(0);
    assert!(t.pool().run(8, &|_| {
        // From the caller's chunk and from a worker's alike: no second job, no deadlock.
        assert!(t.pool().run(5, &|_| {
            total.fetch_add(1, Ordering::Relaxed);
        }));
    }));
    assert_eq!(total.load(Ordering::Relaxed), 40);
    // A panic in the inner job is reported by the inner run, and loses nothing outside it.
    let inner_ok = AtomicBool::new(true);
    assert!(t.pool().run(2, &|_| {
        let ok = t.pool().run(3, &|k| {
            if k == 1 {
                panic!("inner chunk (expected by the test)");
            }
        });
        if !ok {
            inner_ok.store(false, Ordering::Relaxed);
        }
    }));
    assert!(!inner_ok.load(Ordering::Relaxed));
}

#[test]
fn two_callers_share_the_pool_one_job_at_a_time() {
    let t = Threads::new(4).unwrap();
    let in_flight = AtomicUsize::new(0);
    std::thread::scope(|s| {
        for job in 0..6usize {
            let (pool, in_flight) = (t.pool().clone(), &in_flight);
            s.spawn(move || {
                let hits = AtomicUsize::new(0);
                let seen = Mutex::new(HashSet::new());
                assert!(pool.run(50, &|_| {
                    // The job id of every chunk in flight is this job's.
                    in_flight.store(job + 1, Ordering::SeqCst);
                    std::thread::yield_now();
                    seen.lock().unwrap().insert(in_flight.load(Ordering::SeqCst));
                    hits.fetch_add(1, Ordering::Relaxed);
                }));
                assert_eq!(hits.load(Ordering::Relaxed), 50);
                assert_eq!(*seen.lock().unwrap(), HashSet::from([job + 1]), "no chunk of another job ran meanwhile");
            });
        }
    });
}

#[test]
fn shutdown_ends_the_workers_and_a_later_job_runs_on_the_caller() {
    let t = Threads::new(4).unwrap();
    let pool = t.pool().clone();
    assert_eq!(pool.joined(), 3);
    drop(t);
    assert_eq!(pool.joined(), 0, "the workers left");
    let me = std::thread::current().id();
    let hits = AtomicUsize::new(0);
    assert!(pool.run(9, &|_| {
        assert_eq!(std::thread::current().id(), me);
        hits.fetch_add(1, Ordering::Relaxed);
    }));
    assert_eq!(hits.load(Ordering::Relaxed), 9);
}

/// Shutdown in the middle of a job (D22 review F-C, 2026-11-28): a worker
/// ends the chunk it is running and claims no other; the job's caller runs
/// what is left, and every chunk still runs once. In a browser
/// `Worker.terminate()` does not wait for the worker, so a worker that went
/// on claiming chunks after shutdown could still be writing while the loader
/// zero-fills the memory.
#[test]
fn after_shutdown_a_worker_claims_no_chunk_and_the_caller_runs_the_rest() {
    const CHUNKS: usize = 200;
    let t = Threads::new(3).unwrap();
    let pool = t.pool().clone();
    let me = std::thread::current().id();
    let hits: Vec<AtomicUsize> = (0..CHUNKS).map(|_| AtomicUsize::new(0)).collect();
    let on_workers = AtomicUsize::new(0);
    let at_shutdown = AtomicUsize::new(usize::MAX);
    let ok = pool.run(CHUNKS, &|k| {
        if k == 0 {
            // Chunk 0 is the caller's: `run` claims it before it lets go of the lock.
            assert_eq!(std::thread::current().id(), me);
            let t0 = std::time::Instant::now();
            while on_workers.load(Ordering::SeqCst) < 2 && t0.elapsed() < Duration::from_secs(20) {
                std::thread::yield_now();
            }
            pool.shutdown();
            at_shutdown.store(on_workers.load(Ordering::SeqCst), Ordering::SeqCst);
            // Time for the workers to run every other chunk, were they still claiming.
            std::thread::sleep(Duration::from_millis(300));
        } else if std::thread::current().id() != me {
            on_workers.fetch_add(1, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(1));
        }
        hits[k].fetch_add(1, Ordering::Relaxed);
    });
    assert!(ok);
    assert!(hits.iter().all(|h| h.load(Ordering::Relaxed) == 1), "every chunk ran once");
    let started = at_shutdown.load(Ordering::SeqCst);
    assert!(started >= 2, "both workers were inside the job before shutdown ({started} chunks)");
    // A worker may have claimed one chunk just before shutdown and started it
    // just after the count was read: at most one per worker.
    let after = on_workers.load(Ordering::SeqCst) - started;
    assert!(after <= 2, "{after} chunks started on workers after shutdown");
    assert_eq!(pool.joined(), 0, "the workers left");
}

/// A worker that joins after shutdown, while a job is still in flight, takes
/// no chunk of it and runs no after-job hook: it returns at once.
#[test]
fn a_worker_that_joins_after_shutdown_takes_no_chunk_of_the_job_in_flight() {
    let hooks = Arc::new(AtomicUsize::new(0));
    let h = hooks.clone();
    let pool = Pool::with_after_job(Arc::new(move || {
        h.fetch_add(1, Ordering::SeqCst);
    }));
    let me = std::thread::current().id();
    let elsewhere = AtomicUsize::new(0);
    let returned = Arc::new(AtomicBool::new(false));
    let prompt = AtomicBool::new(false);
    let late = Mutex::new(None);
    let hits: Vec<AtomicUsize> = (0..16).map(|_| AtomicUsize::new(0)).collect();
    let ok = pool.run(16, &|k| {
        if k == 0 {
            pool.shutdown();
            let (p, r) = (pool.clone(), returned.clone());
            *late.lock().unwrap() = Some(std::thread::spawn(move || {
                p.worker_main();
                r.store(true, Ordering::SeqCst);
            }));
            // Not a join: a worker that kept serving this job would wait for its caller.
            let t0 = std::time::Instant::now();
            while !returned.load(Ordering::SeqCst) && t0.elapsed() < Duration::from_secs(5) {
                std::thread::sleep(Duration::from_millis(1));
            }
            prompt.store(returned.load(Ordering::SeqCst), Ordering::SeqCst);
        }
        if std::thread::current().id() != me {
            elsewhere.fetch_add(1, Ordering::SeqCst);
        }
        hits[k].fetch_add(1, Ordering::Relaxed);
    });
    late.lock().unwrap().take().unwrap().join().unwrap();
    assert!(ok);
    assert!(hits.iter().all(|h| h.load(Ordering::Relaxed) == 1), "every chunk ran once");
    assert_eq!(elsewhere.load(Ordering::SeqCst), 0, "the late worker ran no chunk");
    assert_eq!(hooks.load(Ordering::SeqCst), 0, "the late worker ran no after-job hook");
    assert!(prompt.load(Ordering::SeqCst), "the late worker returned while the job was in flight");
    assert_eq!(pool.joined(), 0);
}

/// A worker that dies inside a task, as a wasm thread does on a trap: it says
/// so and never runs again (here it parks for ever, holding its abandoned
/// frame, as a trapped instance does).
#[test]
#[allow(unsafe_code)]
fn a_thread_that_dies_inside_a_task_is_reported_and_the_job_still_ends() {
    for workers in [1usize, 3, 7] {
        let pool = Pool::new();
        for _ in 0..workers {
            let p = pool.clone();
            // Detached: the dead one never returns, so nothing joins them.
            std::thread::spawn(move || p.worker_main());
        }
        pool.wait_joined(workers);
        let me = std::thread::current().id();
        let died = AtomicBool::new(false);
        let ran = AtomicUsize::new(0);
        let barrier = Barrier::new(workers + 1);
        let ok = pool.run(workers + 1 + 32, &|k| {
            if k <= workers {
                // Every thread is inside the job before one of the workers dies.
                barrier.wait();
            }
            if std::thread::current().id() != me && !died.swap(true, Ordering::SeqCst) {
                // SAFETY: this thread parks for ever right after the report.
                unsafe { pool.worker_died() };
                loop {
                    std::thread::park();
                }
            }
            ran.fetch_add(1, Ordering::Relaxed);
        });
        assert!(!ok, "{workers} workers: the lost chunk is reported");
        assert_eq!(ran.load(Ordering::Relaxed), workers + 32, "every other chunk ran");
        assert_eq!(pool.dead(), 1);
        assert_eq!(pool.joined(), workers - 1);
        // The survivors still serve.
        let again = AtomicUsize::new(0);
        assert!(pool.run(40, &|_| {
            again.fetch_add(1, Ordering::Relaxed);
        }));
        assert_eq!(again.load(Ordering::Relaxed), 40);
        pool.shutdown();
    }
}

/// `worker_died` from a thread that was not in a task (it died while idle, or
/// before it joined) only counts it: no chunk is lost, no count goes wrong.
#[test]
#[allow(unsafe_code)]
fn a_thread_that_dies_outside_a_task_only_counts() {
    let t = Threads::new(3).unwrap();
    let pool = t.pool().clone();
    let p = pool.clone();
    std::thread::spawn(move || {
        // SAFETY: this thread never joined and ends here.
        unsafe { p.worker_died() }
    })
    .join()
    .unwrap();
    assert_eq!(pool.dead(), 1);
    assert_eq!(pool.joined(), 2, "the live workers stay counted");
    let hits = AtomicUsize::new(0);
    assert!(pool.run(16, &|_| {
        hits.fetch_add(1, Ordering::Relaxed);
    }));
    assert_eq!(hits.load(Ordering::Relaxed), 16);
}

/// Many short jobs on many threads: no chunk lost or doubled, no job hung.
#[test]
fn a_thousand_small_jobs() {
    let t = Threads::new(8).unwrap();
    for round in 0..1_000usize {
        let chunks = 1 + round % 17;
        let sum = AtomicUsize::new(0);
        assert!(t.pool().run(chunks, &|k| {
            sum.fetch_add(k + 1, Ordering::Relaxed);
        }));
        assert_eq!(sum.load(Ordering::Relaxed), chunks * (chunks + 1) / 2, "round {round}");
    }
    assert!(t.pool().chunks_by_workers() > 0, "the workers took part");
}
