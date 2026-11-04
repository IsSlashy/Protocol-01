//! [ops-3 2026-11-04] D5, second half: a configuration change is due P_DELAY unix seconds after its proposal
//! (C_PEND_AT, the former C_PEND_SLOT). The edges value_pool_end_to_end does not reach: the 2026 floor exactly,
//! a P_DELAY of 0 (still one second), a pending time exactly at the floor, and the apply under a negative clock.

use super::*;

#[test]
fn value_pool_config_delay_in_seconds() {
    let mut pl = fresh_pool();
    let params = vp::launch_params();
    let d = params[vp::P_DELAY];
    assert_eq!(d, 1_209_600);
    let auth = pl.payer.pubkey();
    let cfg = pl.config();
    let pend_at = |pl: &Pool| rd(&pl.data(&cfg), vp::C_PEND_AT);
    let apply = || vp_ix("vp_config_apply", &auth, vec![AccountMeta::new(cfg, false)], &[]);
    let mut zero = params;
    zero[vp::P_DELAY] = 0;

    // the floor, to the second: 2026-01-01T00:00:00Z proposes, one second before does not
    pl.set_time(vp::PEND_AT_MIN as i64 - 1);
    let ix = propose_ix(&pl, &auth, zero, 0);
    pl.refused(&[ix], &[], code::CONFIG_DELAY, "a proposal one second before 2026");
    let t = vp::PEND_AT_MIN as i64;
    pl.set_time(t);
    let ix = propose_ix(&pl, &auth, zero, 0);
    pl.must(&[ix], &[], "a proposal at 2026-01-01T00:00:00Z");
    assert_eq!(pend_at(&pl), vp::PEND_AT_MIN + d, "due the launch P_DELAY later, in seconds");

    // a negative clock never applies (it reads as 0, below every due time)
    pl.set_time(-1);
    let ix = apply();
    pl.refused(&[ix], &[], code::CONFIG_DELAY, "apply under a negative clock");
    pl.set_time(t + d as i64 - 1);
    let ix = apply();
    pl.refused(&[ix], &[], code::CONFIG_DELAY, "apply one second early");
    pl.set_time(t + d as i64);
    let ix = apply();
    pl.must(&[ix], &[], "apply at the due second");
    assert_eq!(pend_at(&pl), 0);
    assert_eq!(rd(&pl.data(&cfg), vp::C_P + 8 * vp::P_DELAY), 0, "P_DELAY 0 in force");

    // P_DELAY 0 still means one second: never proposed and applied in the same second (one transaction)
    let t2 = t + d as i64 + 100;
    pl.set_time(t2);
    let ix = propose_ix(&pl, &auth, params, 0);
    pl.must(&[ix], &[], "a proposal under P_DELAY 0");
    assert_eq!(pend_at(&pl), t2 as u64 + 1);
    let ix = apply();
    pl.refused(&[ix], &[], code::CONFIG_DELAY, "apply in the second of the proposal");
    // a pending time exactly at the floor is a time, applied once the clock is past it
    pl.patch(&cfg, |c| c[vp::C_PEND_AT..vp::C_PEND_AT + 8].copy_from_slice(&vp::PEND_AT_MIN.to_le_bytes()));
    let ix = apply();
    pl.must(&[ix], &[], "a pending time at the floor");
    assert_eq!(rd(&pl.data(&cfg), vp::C_P + 8 * vp::P_DELAY), d, "the launch P_DELAY back in force");
    assert_eq!(pend_at(&pl), 0);
}
