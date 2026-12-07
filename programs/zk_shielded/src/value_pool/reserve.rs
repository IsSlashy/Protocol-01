//! WP10c (founder point 45): the on-chain nullifier reservation. The first
//! transaction of every VJS flow reserves its two nullifiers for its submitter;
//! a rival flow for the same note fails at ITS first transaction, at its own
//! cost; vp_vjs consumes the reservations of its own submitter (and refuses a
//! flow without them); an unused reservation expires W slots after it was made
//! (it then outlives every proof valid when it was made), its bond goes to the
//! fee pot and its rent back to its payer. A third party who learns a
//! nullifier can only reserve it once the owner's reservation has expired,
//! and each such block costs it the bond, which doubles with each unused
//! reservation of the same nullifier in a row (reserve_bond.rs, audit P-2).
//!
//! Account: PDA [S_RES, era u64le, nf value], RES_SIZE bytes (mod.rs layout).

use super::*;

fn res_seeds_ok(res: &Ai, era: u64, nf: &[u8; 32], bump: u8) -> Result<()> {
    let k = Pubkey::create_program_address(&[S_RES, &era.to_le_bytes(), nf, &[bump]], &crate::ID)
        .map_err(|_| error!(VpError::Reservation))?;
    require!(res.key == &k, VpError::Reservation);
    Ok(())
}

fn nf_of(l: &[u64; 4]) -> Result<[u8; 32]> {
    require!(l.iter().all(|&v| v < GL_P), VpError::NonCanonical);
    Ok(nf_value(l))
}

fn add_surplus(pot: &Ai, amount: u64) -> Result<()> {
    let mut d = pot.try_borrow_mut_data()?;
    let s = rd(&d, POT_SURPLUS);
    wr(&mut d, POT_SURPLUS, s.checked_add(amount).ok_or(error!(VpError::Floor))?);
    Ok(())
}

/// All lamports out to `to`, the data emptied and the account handed back to the system program.
fn close_res(res: &Ai, to: &Ai) -> Result<u64> {
    let l = res.lamports();
    move_lamports(res, to, l)?;
    res.resize(0)?;
    res.assign(&system_program::ID);
    Ok(l)
}

/// vp_reserve(era, nf1, nf2). rem: [config, pot (w), system, res1 (w), res2 (w), prev1 (w), prev2 (w)].
/// prev_i is the payer of an expired reservation of nf_i taken over here (its rent goes back to it); any
/// account otherwise (the signer).
pub fn reserve<'info>(signer: &Ai<'info>, rem: &[Ai<'info>], era: u64, nf1: [u64; 4], nf2: [u64; 4]) -> Result<()> {
    require!(rem.len() >= 7, VpError::Account);
    let (config, pot, system) = (&rem[0], &rem[1], &rem[2]);
    chk_cfg(config, era)?;
    let w = {
        let c = config.try_borrow_data()?;
        chk_key(pot, &stored_key(&c, C_POT), M_POT, era)?;
        rd_params(&c, C_P)[P_W]
    };
    require!(system.key == &system_program::ID, VpError::Account);
    let (a, b) = (nf_of(&nf1)?, nf_of(&nf2)?);
    require!(a != b, VpError::SameNullifier);
    let now = Clock::get()?.slot;
    for (nf, res, prev) in [(a, &rem[3], &rem[5]), (b, &rem[4], &rem[6])] {
        one(signer, pot, system, res, prev, era, &nf, now, w)?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn one<'info>(signer: &Ai<'info>, pot: &Ai<'info>, system: &Ai<'info>, res: &Ai<'info>, prev: &Ai<'info>, era: u64, nf: &[u8; 32], now: u64, w: u64) -> Result<()> {
    let era_b = era.to_le_bytes();
    let seeds: [&[u8]; 3] = [S_RES, &era_b, nf];
    let fresh = res.owner == &system_program::ID && res.data_len() == 0;
    let mut next_strikes: u8 = 0;
    let bump = if fresh {
        create_pda(signer, res, system, &seeds, RES_SIZE)?;
        pda(&seeds).1
    } else {
        // an existing reservation: taken over only once expired; its bond to the fee pot, its rent to its payer
        chk(res, M_RES, era)?;
        let (payer, expiry, bond, bump) = {
            let d = res.try_borrow_data()?;
            (stored_key(&d, R_PAYER), rd(&d, R_EXPIRY), rd(&d, R_BOND), d[R_BUMP])
        };
        res_seeds_ok(res, era, nf, bump)?;
        // P-2 (audit 2026-12-04): each reservation of this nullifier that ended unused doubles the next bond
        // (reserve_bond.rs); a live reservation is never taken over
        let strikes = res.try_borrow_data()?[reserve_bond::R_STRIKES];
        next_strikes = match reserve_bond::takeover_strikes(strikes, expiry, w, now) {
            Ok(s) => s,
            Err(reserve_bond::BondErr::Live) => return err!(VpError::Reserved),
            Err(reserve_bond::BondErr::Overflow) => return err!(VpError::Window),
        };
        let new_bond = reserve_bond::bond_for(next_strikes);
        require!(prev.key == &payer, VpError::Reservation);
        // the new payer's rent and bond first (a CPI), then the direct moves: a CPI after a direct move to an
        // account outside it is refused by the runtime as an unbalanced instruction
        let held = res.lamports();
        if prev.key == signer.key {
            // its own expired reservation (a flow of this submitter cut by the network, the payment retried): the
            // rent stays in place, a new bond replaces the one forfeited to the pot. Moving the rent out and back
            // through the same account named twice was refused by the runtime (UnbalancedInstruction, WP10c tests)
            pay(signer, res, system, new_bond)?;
            move_lamports(res, pot, bond)?;
            add_surplus(pot, bond)?;
        } else {
            pay(signer, res, system, rent(RES_SIZE)?.checked_add(new_bond).ok_or(error!(VpError::Floor))?)?;
            move_lamports(res, pot, bond)?;
            add_surplus(pot, bond)?;
            move_lamports(res, prev, held.checked_sub(bond).ok_or(error!(VpError::Floor))?)?;
        }
        bump
    };
    if fresh {
        pay(signer, res, system, RES_BOND_LAMPORTS)?;
    }
    let mut d = res.try_borrow_mut_data()?;
    d.fill(0);
    d[0..8].copy_from_slice(M_RES);
    wr(&mut d, 8, era);
    d[R_PAYER..R_PAYER + 32].copy_from_slice(signer.key.as_ref());
    wr(&mut d, R_EXPIRY, now.checked_add(w).ok_or(error!(VpError::Window))?);
    wr(&mut d, R_BOND, reserve_bond::bond_for(next_strikes));
    d[R_BUMP] = bump;
    d[reserve_bond::R_STRIKES] = next_strikes;
    Ok(())
}

/// vp_expire_reservation (permissionless). rem: [config, pot (w), res (w), payer (w)]. Refused up to and at the
/// expiry slot; the bond to the fee pot, the rest (its rent) to its payer, the account closed.
pub fn expire<'info>(_signer: &Ai<'info>, rem: &[Ai<'info>]) -> Result<()> {
    require!(rem.len() >= 4, VpError::Account);
    let (config, pot, res, payer) = (&rem[0], &rem[1], &rem[2], &rem[3]);
    let era = cfg_era(config)?;
    chk_key(pot, &stored_key(&config.try_borrow_data()?, C_POT), M_POT, era)?;
    chk(res, M_RES, era)?;
    let (who, expiry, bond) = {
        let d = res.try_borrow_data()?;
        (stored_key(&d, R_PAYER), rd(&d, R_EXPIRY), rd(&d, R_BOND))
    };
    // P-2: the close waits for the end of the quiet time after the expiry, so closing and reserving again never
    // wipes the strikes of a nullifier that is being blocked (reserve_bond.rs)
    let w = rd_params(&config.try_borrow_data()?, C_P)[P_W];
    let closable = reserve_bond::may_close(expiry, w, Clock::get()?.slot).map_err(|_| error!(VpError::Window))?;
    require!(closable, VpError::Reservation);
    require!(payer.key == &who, VpError::Reservation);
    move_lamports(res, pot, bond)?;
    add_surplus(pot, bond)?;
    close_res(res, payer)?;
    Ok(())
}

/// vp_vjs: the two reservations of the statement's nullifiers, made by this submitter (expired or not: a proof
/// still valid outlives nothing it needs), closed with all their lamports (rent and bond) to the submitter.
pub fn consume<'info>(signer: &Ai<'info>, r1: &Ai<'info>, r2: &Ai<'info>, era: u64, nf1: &[u8; 32], nf2: &[u8; 32]) -> Result<()> {
    // both checked before any lamport moves
    consumable(signer, r1, era, nf1)?;
    consumable(signer, r2, era, nf2)?;
    close_res(r1, signer)?;
    close_res(r2, signer)?;
    Ok(())
}

/// A reservation vp_vjs may consume: a reservation account of this era, at the PDA of this nullifier, made by this
/// submitter.
fn consumable(signer: &Ai, res: &Ai, era: u64, nf: &[u8; 32]) -> Result<()> {
    require!(res.owner == &crate::ID, VpError::Reservation);
    let (payer, bump) = {
        let d = res.try_borrow_data()?;
        require!(d.len() == RES_SIZE && &d[0..8] == M_RES && rd(&d, 8) == era, VpError::Reservation);
        (stored_key(&d, R_PAYER), d[R_BUMP])
    };
    res_seeds_ok(res, era, nf, bump)?;
    require!(&payer == signer.key, VpError::Reservation);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// P-2: the bond arithmetic and the account layout agree: the base bond is the one mod.rs names, and the strikes
    /// byte is padding of the reservation account, after the bump.
    #[test]
    fn bond_base_and_strikes_byte_match_the_account_layout() {
        assert_eq!(reserve_bond::BOND_BASE, RES_BOND_LAMPORTS);
        assert_eq!(reserve_bond::bond_for(0), RES_BOND_LAMPORTS);
        assert!(reserve_bond::R_STRIKES > R_BUMP && reserve_bond::R_STRIKES < RES_SIZE);
        assert!(reserve_bond::R_STRIKES >= R_BOND + 8);
    }

    fn res_data(era: u64, nf: &[u8; 32], payer: &Pubkey) -> (Pubkey, Vec<u8>) {
        let (k, bump) = Pubkey::find_program_address(&[S_RES, &era.to_le_bytes(), nf], &crate::ID);
        let mut d = vec![0u8; RES_SIZE];
        d[0..8].copy_from_slice(M_RES);
        d[8..16].copy_from_slice(&era.to_le_bytes());
        d[R_PAYER..R_PAYER + 32].copy_from_slice(payer.as_ref());
        d[R_BUMP] = bump;
        (k, d)
    }

    /// vp_vjs consumes only reservations made by its own submitter (the key the proof's ext binding commits to) and
    /// only those of the statement's own nullifiers: anyone else's reservation, or a reservation of another
    /// nullifier passed in its place, is refused before any lamport moves.
    #[test]
    fn consume_refuses_another_payers_or_another_nullifiers_reservation() {
        let era = 0u64;
        let (nf1, nf2, nf3) = ([1u8; 32], [2u8; 32], [3u8; 32]);
        let me = Pubkey::new_unique();
        let other = Pubkey::new_unique();
        let sys = system_program::ID;
        let (mut ls, mut ds) = (0u64, Vec::<u8>::new());
        let signer = AccountInfo::new(&me, true, true, &mut ls, &mut ds, &sys, false, 0);
        // made by another payer
        let (k1, mut d1) = res_data(era, &nf1, &other);
        let (k2, mut d2) = res_data(era, &nf2, &other);
        let (mut l1, mut l2) = (2_000_000u64, 2_000_000u64);
        let r1 = AccountInfo::new(&k1, false, true, &mut l1, &mut d1, &crate::ID, false, 0);
        let r2 = AccountInfo::new(&k2, false, true, &mut l2, &mut d2, &crate::ID, false, 0);
        assert!(consumable(&signer, &r1, era, &nf1).is_err() && consumable(&signer, &r2, era, &nf2).is_err());
        assert_eq!(**r1.lamports.borrow(), 2_000_000);
        // made by me, but for another nullifier (nf3) passed as nf1's reservation
        let (k3, mut d3) = res_data(era, &nf3, &me);
        let (k4, mut d4) = res_data(era, &nf2, &me);
        let (mut l3, mut l4) = (2_000_000u64, 2_000_000u64);
        let r3 = AccountInfo::new(&k3, false, true, &mut l3, &mut d3, &crate::ID, false, 0);
        let r4 = AccountInfo::new(&k4, false, true, &mut l4, &mut d4, &crate::ID, false, 0);
        assert!(consumable(&signer, &r3, era, &nf1).is_err());
        // and the right ones pass the check
        assert!(consumable(&signer, &r4, era, &nf2).is_ok());
        assert_eq!(**r3.lamports.borrow(), 2_000_000);
    }
}
