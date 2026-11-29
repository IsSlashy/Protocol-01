//! The pure functions behind the value pool's parameters and crank, against
//! references written apart from them (T1 of the frontier run, 2026-11-04).
//! Each test closes a mutant the litesvm suite left alive: the checkpoint
//! table layout, the door set at its edges, the deposit fee floor, the 40-bit
//! value bound and the crank's batch size.

use zk_shielded::value_pool::{self as vp, ctree};

/// The 1-2-5 series from 1,000 lamports to 5 SOL, written out.
fn series() -> Vec<u64> {
    let mut out = Vec::new();
    let mut p = 1_000u64;
    while p <= 1_000_000_000 {
        out.extend([p, 2 * p, 5 * p]);
        p *= 10;
    }
    out
}

/// The doors a fee and a note minimum require (SD 7.6 G3): the series values
/// strictly above F + V_min + the deposit cost, at most 5 SOL, the first ten.
fn reference_doors(f: u64, v_min: u64) -> Vec<u64> {
    let floor = f + v_min + vp::DEPOSIT_COST;
    series().into_iter().filter(|&v| v > floor && v <= 5_000_000_000).take(10).collect()
}

#[test]
fn checkpoint_table_is_32_bytes_then_64_per_row() {
    for rows in [1usize, 16, 168, 2016] {
        assert_eq!(vp::ck_size(rows), 32 + 64 * rows, "{rows} rows");
    }
}

#[test]
fn doors_match_the_reference_at_every_edge() {
    let dc = vp::DEPOSIT_COST;
    let mut cases: Vec<(u64, u64)> = vec![(650_000, 2_250_000), (0, 0), (1, 1)];
    for v in series() {
        // the floor exactly on a door, one below it, one above it, and just inside the deposit cost
        for floor in [v, v - 1, v + 1, v.saturating_sub(dc / 2), v.saturating_sub(dc), v + dc] {
            if floor >= dc {
                let rest = floor - dc;
                cases.push((rest / 3, rest - rest / 3));
            }
        }
    }
    for (f, v_min) in cases {
        let (d, n) = vp::doors_for(f, v_min);
        let want = reference_doors(f, v_min);
        assert_eq!(n, want.len(), "f {f} v_min {v_min}");
        assert_eq!(&d[..n], &want[..], "f {f} v_min {v_min}");
        assert!(d[n..].iter().all(|&x| x == 0), "f {f} v_min {v_min}: tail not zero");
    }
}

#[test]
fn a_short_door_set_keeps_five_sol() {
    // floor 0.15 SOL: 0.2, 0.5, 1, 2 and 5 SOL
    let (d, n) = vp::doors_for(50_000_000, 100_000_000 - vp::DEPOSIT_COST);
    assert_eq!(&d[..n], &[200_000_000, 500_000_000, 1_000_000_000, 2_000_000_000, 5_000_000_000]);
    // a floor on 5 SOL leaves no door
    let (_, n) = vp::doors_for(0, 5_000_000_000 - vp::DEPOSIT_COST);
    assert_eq!(n, 0);
}

/// The launch block of value_pool::tests::launch_params (cfg(test) there), written out.
fn launch() -> [u64; vp::N_PARAMS] {
    let mut p = [0u64; vp::N_PARAMS];
    p[vp::P_F] = 650_000;
    p[vp::P_CNOTE] = 10_000_000_000;
    p[vp::P_VMIN] = 2_250_000;
    p[vp::P_VEXIT] = 1_600_000;
    p[vp::P_KAPPA] = vp::KAPPA;
    p[vp::P_BOND] = 10_000_000;
    p[vp::P_LEASE] = 150;
    p[vp::P_E] = 750;
    p[vp::P_W] = 2_250;
    p[vp::P_LOUT] = 100_000_000_000;
    p[vp::P_LFEE] = 20_000 * 650_000;
    p[vp::P_TVL] = 1_000_000_000_000;
    p[vp::P_DELAY] = 1_209_600; // T7 merge: seconds since spend-brake (D5); this test was written on master's 3,024,000 slots
    p[vp::P_CULIM] = 1_400_000;
    p[vp::P_MIGCAP] = 100_000_000_000;
    let doors = [5_000_000, 10_000_000, 20_000_000, 50_000_000, 100_000_000, 200_000_000, 500_000_000, 1_000_000_000, 2_000_000_000, 5_000_000_000];
    p[vp::P_NDOORS] = 10;
    p[vp::P_DOORS..vp::P_DOORS + 10].copy_from_slice(&doors);
    p
}

#[test]
fn the_launch_block_is_valid() {
    vp::validate_params(&launch(), None).unwrap();
    vp::validate_deposit_fee(&launch(), vp::DEPOSIT_FEE_BPS_MAX).unwrap();
}

/// A parameter block whose door list is the given one.
fn with_doors(doors: &[u64]) -> [u64; vp::N_PARAMS] {
    let mut p = launch();
    p[vp::P_NDOORS] = doors.len() as u64;
    for i in 0..10 {
        p[vp::P_DOORS + i] = doors.get(i).copied().unwrap_or(0);
    }
    p
}

#[test]
fn the_deposit_fee_floor_is_exact() {
    // F + V_min + the deposit cost = 1,990,000 and one door of 2,000,000: a fee of 10,000 (50 bps) leaves
    // exactly the floor, which is refused; 49 bps leaves 200 above it.
    let mut p = with_doors(&[2_000_000]);
    p[vp::P_F] = 4_531;
    p[vp::P_VMIN] = 1_990_000 - 4_531 - vp::DEPOSIT_COST;
    assert_eq!(p[vp::P_F] + p[vp::P_VMIN] + vp::DEPOSIT_COST, 1_990_000);
    assert_eq!(vp::deposit_fee(2_000_000, 50), 10_000);
    assert!(vp::validate_deposit_fee(&p, 50).is_err(), "a note of exactly the floor accepted");
    vp::validate_deposit_fee(&p, 49).unwrap();
}

fn err_name(r: anchor_lang::Result<()>) -> String {
    format!("{:?}", r.expect_err("accepted"))
}

#[test]
fn the_value_bound_is_forty_bits_exactly() {
    let v40 = 1u64 << 40;
    for (k, name) in [(vp::P_F, "F"), (vp::P_CNOTE, "C_note"), (vp::P_VMIN, "V_min")] {
        let mut p = launch();
        p[k] = v40;
        let e = err_name(vp::validate_params(&p, None));
        assert!(e.contains("ValueBound"), "{name} = 2^40: {e}");
    }
    // 2^40 - 1 passes the bound (and then fails the invariants that tie F, V_exit and V_min, not the bound)
    let mut p = launch();
    p[vp::P_F] = v40 - 1;
    let e = err_name(vp::validate_params(&p, None));
    assert!(!e.contains("ValueBound"), "F = 2^40 - 1 hit the bound: {e}");
}

/// The largest k <= 5 with 2^k <= min(32, avail) and 2^k dividing leaf_count.
fn reference_batch_k(leaf_count: u64, avail: u64) -> u64 {
    (0..=5u64).rev().find(|&k| (1u64 << k) <= avail.min(32).max(1) && leaf_count % (1u64 << k) == 0).unwrap()
}

#[test]
fn the_crank_takes_the_largest_aligned_batch() {
    for leaf_count in 0..300u64 {
        for avail in 0..80u64 {
            assert_eq!(ctree::batch_k(leaf_count, avail), reference_batch_k(leaf_count, avail), "leaves {leaf_count} avail {avail}");
        }
    }
    // the throughput the crank is sized for: 32 aligned leaves in one batch
    assert_eq!(ctree::batch_k(0, 1_024), 5);
    assert_eq!(ctree::batch_k(64, 32), 5);
    assert_eq!(ctree::batch_k(48, 40), 4);
}
