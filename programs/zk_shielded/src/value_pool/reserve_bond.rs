//! The bond of a nullifier reservation that grows with each unused reservation (audit 2026-12-04 P-2, founder
//! decision 2026-12-07 "caution qui double"). Wired since 2026-12-07: `reserve.rs` reads it in `one` (the bond a
//! takeover must post) and in `expire` (the close waits for the quiet time). Pure arithmetic, pinned by host tests.
//!
//! The defect: anyone who learns a nullifier can reserve it with no proof. A reservation that is never consumed
//! expires after W slots and forfeits a flat bond, and the same stranger can reserve again at once. The note stays
//! unspendable for as long as the stranger pays the flat bond per window.
//!
//! The rule here: the reservation account remembers how many reservations of its nullifier in a row ended unused (its
//! strikes, one byte of the account's padding at `R_STRIKES`). The next reservation of that nullifier must hold
//! `bond_for(strikes)`: the base bond doubled per strike, up to `STRIKE_CAP` doublings. The memory lives in the
//! account, so the account may not be closed and created again to wipe it: `may_close` refuses the permissionless
//! close until `QUIET_WINDOWS` windows have passed after the expiry. A takeover inside that quiet time adds a strike;
//! a takeover after it starts again from zero (nobody blocked the note for that long, so it was spendable).
//!
//! What it does to each party:
//! - the owner whose payment lands gets the whole bond back, whatever its size (reserve.rs `consume` closes the
//!   account to the submitter), so the growth costs an honest flow nothing but the lamports it must hold meanwhile;
//! - a submitter whose own flow fails forfeits the bond it posted, as today, and its retry posts the next size;
//! - a stranger who blocks a note window after window forfeits 1, 2, 4, ... up to 2^STRIKE_CAP base bonds.
//!
//! What it does NOT do: it gives the owner no priority. A stranger can still win the race at each expiry; the rule
//! only makes each win cost twice the last. The relay must read the bond a nullifier asks before it reserves, and
//! refuse to post one above its own ceiling, or a caller could make it forfeit a large bond on a flow built to fail.

/// the base bond, the one `mod.rs` names RES_BOND_LAMPORTS (pinned equal by a test of the wiring step)
pub const BOND_BASE: u64 = 1_000_000;
/// at most this many doublings: the largest bond is BOND_BASE << STRIKE_CAP = 1,024,000,000 lamports
pub const STRIKE_CAP: u8 = 10;
/// the windows (of W slots each) after an expiry during which the account keeps its strikes and cannot be closed
pub const QUIET_WINDOWS: u64 = 16;
/// the strikes byte: the first of the seven padding bytes after the bump (mod.rs R_BUMP = 64), zero in every
/// reservation made before this rule
pub const R_STRIKES: usize = 65;

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum BondErr {
    /// the reservation has not expired: `now` is at or before its expiry slot
    Live,
    /// a slot sum left u64
    Overflow,
}

/// The bond a reservation with `strikes` unused reservations before it must hold.
pub fn bond_for(strikes: u8) -> u64 {
    let k = if strikes > STRIKE_CAP { STRIKE_CAP } else { strikes };
    BOND_BASE << k
}

/// The last slot of the quiet time that follows `expiry`, for a window of `w` slots.
pub fn quiet_end(expiry: u64, w: u64) -> Result<u64, BondErr> {
    let span = QUIET_WINDOWS.checked_mul(w).ok_or(BondErr::Overflow)?;
    expiry.checked_add(span).ok_or(BondErr::Overflow)
}

/// The strikes of the reservation that takes over one that expired at `expiry` with `strikes`, at slot `now`.
/// Refused while the old one is live. Inside the quiet time: one more strike (it stops at 255, far past the cap).
/// After the quiet time: zero.
pub fn takeover_strikes(strikes: u8, expiry: u64, w: u64, now: u64) -> Result<u8, BondErr> {
    if now <= expiry {
        return Err(BondErr::Live);
    }
    if now > quiet_end(expiry, w)? {
        return Ok(0);
    }
    Ok(strikes.saturating_add(1))
}

/// Whether the permissionless close of an unused reservation is allowed at `now`: only after the quiet time, so a
/// close followed by a fresh reservation never wipes the strikes of a nullifier that is being blocked.
pub fn may_close(expiry: u64, w: u64, now: u64) -> Result<bool, BondErr> {
    Ok(now > quiet_end(expiry, w)?)
}

/// What blocking one nullifier for `windows` windows in a row costs in forfeited bonds, the first reservation
/// included (None past u64). For the budget and the docs; no instruction uses it.
pub fn block_cost(windows: u64) -> Option<u64> {
    let mut sum: u64 = 0;
    let mut i: u64 = 0;
    while i < windows {
        let s = if i > STRIKE_CAP as u64 { STRIKE_CAP } else { i as u8 };
        sum = sum.checked_add(bond_for(s))?;
        i += 1;
    }
    Some(sum)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bond_doubles_per_strike_and_stops_at_the_cap() {
        assert_eq!(bond_for(0), 1_000_000);
        assert_eq!(bond_for(1), 2_000_000);
        assert_eq!(bond_for(2), 4_000_000);
        assert_eq!(bond_for(9), 512_000_000);
        assert_eq!(bond_for(10), 1_024_000_000);
        assert_eq!(bond_for(11), 1_024_000_000);
        assert_eq!(bond_for(255), 1_024_000_000);
        for s in 0..STRIKE_CAP {
            assert_eq!(bond_for(s + 1), 2 * bond_for(s));
        }
    }

    #[test]
    fn a_live_reservation_is_never_taken_over() {
        assert_eq!(takeover_strikes(0, 100, 10, 0), Err(BondErr::Live));
        assert_eq!(takeover_strikes(0, 100, 10, 99), Err(BondErr::Live));
        // at the expiry slot itself it is still live, like reserve.rs `now > expiry`
        assert_eq!(takeover_strikes(0, 100, 10, 100), Err(BondErr::Live));
        assert_eq!(takeover_strikes(7, 100, 10, 100), Err(BondErr::Live));
        assert_eq!(takeover_strikes(0, 100, 10, 101), Ok(1));
    }

    #[test]
    fn a_takeover_inside_the_quiet_time_adds_one_strike_and_after_it_starts_from_zero() {
        // expiry 1,000, W 10: the quiet time ends at slot 1,160 included
        assert_eq!(quiet_end(1_000, 10), Ok(1_160));
        assert_eq!(takeover_strikes(3, 1_000, 10, 1_001), Ok(4));
        assert_eq!(takeover_strikes(3, 1_000, 10, 1_160), Ok(4));
        assert_eq!(takeover_strikes(3, 1_000, 10, 1_161), Ok(0));
        assert_eq!(takeover_strikes(3, 1_000, 10, u64::MAX), Ok(0));
        assert_eq!(takeover_strikes(0, 1_000, 10, 1_050), Ok(1));
    }

    #[test]
    fn strikes_stop_at_255_and_the_bond_stays_at_its_cap() {
        assert_eq!(takeover_strikes(254, 5, 1, 6), Ok(255));
        assert_eq!(takeover_strikes(255, 5, 1, 6), Ok(255));
        assert_eq!(bond_for(takeover_strikes(255, 5, 1, 6).unwrap()), BOND_BASE << STRIKE_CAP);
    }

    #[test]
    fn the_close_waits_for_the_end_of_the_quiet_time_so_a_close_never_wipes_the_strikes() {
        assert_eq!(may_close(1_000, 10, 1_000), Ok(false));
        assert_eq!(may_close(1_000, 10, 1_001), Ok(false));
        assert_eq!(may_close(1_000, 10, 1_160), Ok(false));
        assert_eq!(may_close(1_000, 10, 1_161), Ok(true));
        // at every slot after the expiry exactly one of the two holds: the account cannot be closed and a takeover
        // adds a strike, or it can be closed and a takeover starts from zero anyway
        for now in 1_001..1_200u64 {
            let closable = may_close(1_000, 10, now).unwrap();
            let next = takeover_strikes(5, 1_000, 10, now).unwrap();
            assert_eq!(closable, next == 0, "slot {now}");
            assert_eq!(!closable, next == 6, "slot {now}");
        }
    }

    #[test]
    fn slot_sums_that_leave_u64_are_refused_not_wrapped() {
        assert_eq!(quiet_end(u64::MAX, 1), Err(BondErr::Overflow));
        assert_eq!(quiet_end(0, u64::MAX), Err(BondErr::Overflow));
        assert_eq!(quiet_end(u64::MAX - 160, 10), Ok(u64::MAX));
        assert_eq!(quiet_end(u64::MAX - 159, 10), Err(BondErr::Overflow));
        assert_eq!(takeover_strikes(1, 10, u64::MAX, 11), Err(BondErr::Overflow));
        assert_eq!(may_close(10, u64::MAX, 11), Err(BondErr::Overflow));
        // a live reservation answers Live before any sum is made
        assert_eq!(takeover_strikes(1, 10, u64::MAX, 10), Err(BondErr::Live));
        // W = 0 (refused by validate_params, kept total here): the quiet time is empty
        assert_eq!(quiet_end(77, 0), Ok(77));
        assert_eq!(takeover_strikes(4, 77, 0, 78), Ok(0));
    }

    #[test]
    fn blocking_a_note_costs_the_sum_of_the_growing_bonds() {
        assert_eq!(block_cost(0), Some(0));
        assert_eq!(block_cost(1), Some(1_000_000));
        assert_eq!(block_cost(2), Some(3_000_000));
        assert_eq!(block_cost(11), Some(2_047_000_000));
        assert_eq!(block_cost(12), Some(3_071_000_000));
        // 96 windows in a row: 2,047,000,000 + 85 x 1,024,000,000
        assert_eq!(block_cost(96), Some(89_087_000_000));
        // the flat rule this replaces: 96 x 1,000,000
        assert!(block_cost(96).unwrap() > 900 * 96 * BOND_BASE);
        // replayed step by step through takeover_strikes, the same sum
        let (w, mut expiry, mut strikes, mut paid) = (2_250u64, 2_250u64, 0u8, bond_for(0));
        for _ in 1..96 {
            let now = expiry + 1;
            strikes = takeover_strikes(strikes, expiry, w, now).unwrap();
            paid += bond_for(strikes);
            expiry = now + w;
        }
        assert_eq!(Some(paid), block_cost(96));
    }

    #[test]
    fn the_strikes_byte_is_padding_of_the_72_byte_account_after_the_bump() {
        assert_eq!(R_STRIKES, 65);
        assert!(R_STRIKES > 64 && R_STRIKES < 72);
    }
}
