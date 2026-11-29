//! [WP8] migrate_v1 and sweep_migrate (SD 7.4). v1 stays alive (founder,
//! 2026-09-28): both are an option next to a fully working v1.

use super::*;
use crate::errors::ZkShieldedError;
use crate::instructions::unshield_denominated_stark_v4::{
    consume_v1, finish_v1_consume, UnshieldDenominatedStarkV4, V1Consumed,
};

pub const S_MIG: &[u8] = b"P01/v2/migrate";
/// The v1 pools migrate_v1 takes: native SOL, notes of 0.1, 1 and 10 SOL
/// (founder decision 2026-10-04, point 4: every v1 note pays through v2).
pub const V1_SOL_DENOMS: [u64; 3] = [100_000_000, 1_000_000_000, 10_000_000_000];
/// What the v1 unshield pays its recipient for a SOL note of 10, 1 and 0.1 SOL
/// (the denomination minus the 0.5% unshield fee), largest first.
pub const SWEEP_P: [u64; 3] = [9_950_000_000, 995_000_000, 99_500_000];

pub fn x_bytes(x: &[u64; 4]) -> [u8; 32] {
    let mut b = [0u8; 32];
    for i in 0..4 {
        b[8 * i..8 * i + 8].copy_from_slice(&x[i].to_le_bytes());
    }
    b
}
pub fn mig_key(era: u64, x: &[u64; 4]) -> (Pubkey, u8) {
    pda(&[S_MIG, &era.to_le_bytes(), &x_bytes(x)])
}

/// The checks of a deposit (current era, not paused, not closed, its own
/// vault, pot and queue), the stage TVL cap and the per-epoch migration cap.
/// The note cap: a migrated v1 note may equal C_note (a note is in [V_min,
/// C_note], D-V6: the 10 SOL v1 note at C_note = 10 SOL); a swept amount stays
/// strictly below it (SD 7.4 rule 4).
fn mig_checks(config: &Ai, vault: &Ai, pot: &Ai, queue: &Ai, value: u64, at_cap: bool) -> Result<(u64, [u64; N_PARAMS])> {
    let era = cfg_era(config)?;
    let c = config.try_borrow_data()?;
    require!(rd(&c, C_PAUSED) & DEPOSITS_PAUSED == 0, VpError::Paused);
    require!(rd(&c, C_CLOSED) == 0, VpError::EraClosed);
    chk_key(vault, &stored_key(&c, C_VAULT), M_VLT, era)?;
    chk_key(pot, &stored_key(&c, C_POT), M_POT, era)?;
    chk_key(queue, &stored_key(&c, C_QUEUE), M_QUE, era)?;
    let p = rd_params(&c, C_P);
    require!((value < p[P_CNOTE] || (at_cap && value == p[P_CNOTE])) && value < V40, VpError::ValueBound);
    tvl_check(&c, value)?;
    let epoch = Clock::get()?.slot / p[P_E];
    let m = if rd(&c, C_MIG_EPOCH) == epoch { rd(&c, C_MIG_IN) } else { 0 };
    require!(m + value <= p[P_MIGCAP], VpError::MigCap);
    Ok((era, p))
}

/// Append the deposit leaf (kind 1) for X at `value` to the current tree,
/// count it in total_in, the migration cap and the v1 inflow, and log it.
#[allow(clippy::too_many_arguments)]
fn mig_append<'info>(
    signer: &Ai<'info>, config: &Ai<'info>, pot: &Ai<'info>, queue: &Ai<'info>, cur: &Ai<'info>,
    next: &Ai<'info>, system: &Ai<'info>, era: u64, p: &[u64; N_PARAMS], value: u64, x: &[u64; 4],
) -> Result<()> {
    let xd = canonical4(x)?;
    let target = place(config, queue, cur, next, era)?;
    pay(signer, pot, system, KAPPA)?;
    let (seq, idx, leaf);
    {
        let mut q = queue.try_borrow_mut_data()?;
        let mut t = target.try_borrow_mut_data()?;
        let s = rd(&q, Q_TAIL);
        let m = [value, p[P_ASSET], 1, s, 0, 0, 0, x[0], x[1], x[2], x[3], 0, 0, 0, 0, 0, 0, 0, 0];
        let lf = hash_elements(Domain::sponge(262).unwrap(), &m).map_err(|_| error!(VpError::NonCanonical))?;
        leaf = lf.to_bytes();
        let r = enqueue(&mut q, &mut t, &leaf)?;
        seq = r.0;
        idx = r.1;
    }
    let tree_g;
    {
        let mut c = config.try_borrow_mut_data()?;
        let tin = rd128(&c, C_TOTAL_IN);
        wr128(&mut c, C_TOTAL_IN, tin + value as u128);
        let epoch = Clock::get()?.slot / p[P_E];
        let m = if rd(&c, C_MIG_EPOCH) == epoch { rd(&c, C_MIG_IN) } else { 0 };
        wr(&mut c, C_MIG_EPOCH, epoch);
        wr(&mut c, C_MIG_IN, m + value);
        let v1 = rd(&c, C_V1_INFLOW);
        wr(&mut c, C_V1_INFLOW, v1 + value);
        tree_g = rd(&c, C_CUR_TREE);
    }
    let mut log = Vec::with_capacity(7 + 8 + 8 + 32 + 32 + 8);
    log.extend_from_slice(b"P1V2MIG");
    log.extend_from_slice(&seq.to_le_bytes());
    log.extend_from_slice(&value.to_le_bytes());
    log.extend_from_slice(&xd.to_bytes());
    log.extend_from_slice(&leaf);
    log.extend_from_slice(&(tree_g as u32).to_le_bytes());
    log.extend_from_slice(&(idx as u32).to_le_bytes());
    sol_log_data(&[&log]);
    Ok(())
}

/// vp_migrate_v1: the v1 unshield's accounts (recipient = the migration PDA in
/// remaining[0]), then remaining [1..8] = [config (w), vault (w), pot (w),
/// queue (w), current tree (w), next tree (w), instructions sysvar].
#[allow(clippy::too_many_arguments)]
pub fn migrate_v1<'info>(
    mut ctx: Context<'_, '_, 'info, 'info, UnshieldDenominatedStarkV4<'info>>,
    nullifier: [u8; 32], merkle_root: [u8; 32], subtree_root: u64, siblings: Vec<u64>,
    directions: Vec<u8>, recipient: [u8; 32], era: u64, x: [u64; 4],
) -> Result<()> {
    let rem = ctx.remaining_accounts;
    require!(rem.len() >= 8, VpError::Account);
    let (mig, config, vault, pot, queue, cur, next, ixs) = (&rem[0], &rem[1], &rem[2], &rem[3], &rem[4], &rem[5], &rem[6], &rem[7]);
    // 1. recipient binding: the proof's recipient is the PDA of (era, X)
    let (mkey, _) = mig_key(era, &x);
    require!(Pubkey::new_from_array(recipient) == mkey && mig.key == &mkey, VpError::MigrateRecipient);
    // 2. the native-SOL v1 pools of 0.1, 1 and 10 SOL only
    let denom = {
        let pool = &ctx.accounts.denominated_pool;
        require!(
            pool.token_mint == anchor_lang::system_program::ID && V1_SOL_DENOMS.contains(&pool.denomination),
            VpError::MigratePool
        );
        pool.denomination
    };
    let (cfg_e, p) = mig_checks(config, vault, pot, queue, denom, true)?;
    require!(era == cfg_e, VpError::MigrateRecipient);
    one_deposit(ixs)?;
    // 3. the v1 unshield's own consume path
    let V1Consumed { amount, clock, .. } =
        consume_v1(&mut ctx, nullifier, merkle_root, subtree_root, &siblings, &directions, &mkey)?;
    require!(amount == denom, VpError::MigratePool);
    // 4. payout: exactly the denomination, from the v1 pool's lamports into the vault
    let pool_ai = ctx.accounts.denominated_pool.to_account_info();
    let min_rent = Rent::get()?.minimum_balance(pool_ai.data_len());
    require!(pool_ai.lamports().saturating_sub(min_rent) >= amount, ZkShieldedError::InsufficientPoolBalance);
    move_lamports(&pool_ai, vault, amount)?;
    let signer = ctx.accounts.payer.to_account_info();
    let system = ctx.accounts.system_program.to_account_info();
    mig_append(&signer, config, pot, queue, cur, next, &system, era, &p, amount, &x)?;
    finish_v1_consume(&mut ctx.accounts.denominated_pool, amount, clock.unix_timestamp)?;
    Ok(())
}

/// vp_sweep_migrate(era, X): rem [config (w), vault (w), pot (w), queue (w),
/// current tree (w), next tree (w), migration PDA (w), instructions sysvar, system].
pub fn sweep_migrate<'info>(signer: &Ai<'info>, rem: &[Ai<'info>], era: u64, x: [u64; 4]) -> Result<()> {
    require!(rem.len() >= 9, VpError::Account);
    let (config, vault, pot, queue, cur, next, mig, ixs, system) =
        (&rem[0], &rem[1], &rem[2], &rem[3], &rem[4], &rem[5], &rem[6], &rem[7], &rem[8]);
    require!(system.key == &system_program::ID, VpError::Account);
    let (mkey, bump) = mig_key(era, &x);
    require!(mig.key == &mkey && mig.owner == &system_program::ID, VpError::MigrateRecipient);
    let held = mig.lamports();
    let amount = SWEEP_P.iter().copied().find(|&a| held >= a).ok_or(error!(VpError::SweepLow))?;
    let (cur_e, p) = mig_checks(config, vault, pot, queue, amount, false)?;
    require!(era <= cur_e, VpError::MigrateRecipient);
    one_deposit(ixs)?;
    let rest = held - amount;
    let dust = if rest > 0 && rest < RENT_EMPTY { rest } else { 0 };
    let xb = x_bytes(&x);
    let eb = era.to_le_bytes();
    let seeds: &[&[u8]] = &[S_MIG, &eb, &xb, &[bump]];
    invoke_signed(&system_instruction::transfer(mig.key, vault.key, amount), &[mig.clone(), vault.clone(), system.clone()], &[seeds])?;
    if dust > 0 {
        invoke_signed(&system_instruction::transfer(mig.key, pot.key, dust), &[mig.clone(), pot.clone(), system.clone()], &[seeds])?;
        let mut d = pot.try_borrow_mut_data()?;
        let s = rd(&d, POT_SURPLUS);
        wr(&mut d, POT_SURPLUS, s + dust);
    }
    mig_append(signer, config, pot, queue, cur, next, system, cur_e, &p, amount, &x)
}
