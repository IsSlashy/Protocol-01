//! One opt-in reserve for the public deposit fees of a net-envelope era.
//! D79 (founder 2026-12-01, "cap + sweep"): the relayer's refills add up to one target per period, and the authority
//! sweeps what is above the reserve's rent plus one target to the treasury of the build, so the accumulated fees are
//! never within reach of the relayer key.
use super::*;

/// The reserve of `era`: its address, owner, magic and era, in either layout (deposits pay into both).
pub(super) fn check(account: &Ai, era: u64) -> Result<()> {
    chk_key(account, &pda(&[S_FEE_RESERVE, &era.to_le_bytes()]).0, M_FEE_RESERVE, era)?;
    require!(account.data_len() == FEE_RESERVE_SIZE || account.data_len() == FEE_RESERVE_SIZE_V1, VpError::Account);
    Ok(())
}

fn check_relayer(relayer: &Ai) -> Result<()> {
    require!(relayer.owner == &system_program::ID && relayer.data_is_empty() && !relayer.executable && relayer.key != &system_program::ID, VpError::Account);
    Ok(())
}

/// The era of a config that carries the reserve marker, and its reserve, for a signer that must be the authority.
fn authority_reserve(authority: &Ai, config: &Ai, reserve: &Ai) -> Result<()> {
    let era = cfg_era(config)?;
    require!(config.data_len() == CFG_FEE_RESERVE_SIZE, VpError::Account);
    require!(stored_key(&config.try_borrow_data()?, C_AUTH) == *authority.key, VpError::Authority);
    check(reserve, era)
}

/// [config (w), reserve (w), relayer, system]. The authority pays the two rent allowances at installation.
pub fn init<'info>(authority: &Ai<'info>, rem: &[Ai<'info>], target_lamports: u64) -> Result<()> {
    require!(rem.len() == 4, VpError::Account);
    let (config, reserve, relayer, system) = (&rem[0], &rem[1], &rem[2], &rem[3]);
    let era = cfg_era(config)?;
    {
        let c = config.try_borrow_data()?;
        require!(stored_key(&c, C_AUTH) == *authority.key, VpError::Authority);
        require!(rd(&c, C_CLOSED) == 0, VpError::EraClosed);
        require!(c.len() == CFG_SIZE && net_envelope_doors(&rd_params(&c, C_P)), VpError::ConfigInvariant);
    }
    require!(system.key == &system_program::ID && relayer.key != reserve.key, VpError::Account);
    check_relayer(relayer)?;
    require!(target_lamports >= rent(0)?, VpError::ConfigInvariant);
    create_pda(authority, reserve, system, &[S_FEE_RESERVE, &era.to_le_bytes()], FEE_RESERVE_SIZE)?;
    {
        let mut d = reserve.try_borrow_mut_data()?;
        d[0..8].copy_from_slice(M_FEE_RESERVE);
        wr(&mut d, 8, era);
        wr32(&mut d, FR_RELAYER, &relayer.key.to_bytes());
        wr(&mut d, FR_TARGET, target_lamports);
        wr(&mut d, FR_PERIOD, REFILL_PERIOD_DEFAULT);
    }
    pay(authority, config, system, rent(CFG_FEE_RESERVE_SIZE)?.saturating_sub(config.lamports()))?;
    config.resize(CFG_FEE_RESERVE_SIZE)?;
    config.try_borrow_mut_data()?[CFG_SIZE..].copy_from_slice(M_FEE_RESERVE);
    Ok(())
}

/// [config, reserve (w), relayer (w)]. Permissionless: every caller computes the same amount from live balances, the
/// clock and the reserve's period (refill_step); a reserve of the layout before D79 is refused until it is migrated.
pub fn refill(rem: &[Ai]) -> Result<()> {
    require!(rem.len() == 3, VpError::Account);
    let (config, reserve, relayer) = (&rem[0], &rem[1], &rem[2]);
    let era = cfg_era(config)?;
    require!(config.data_len() == CFG_FEE_RESERVE_SIZE, VpError::Account);
    check(reserve, era)?;
    require!(reserve.data_len() == FEE_RESERVE_SIZE, VpError::ReserveLayout);
    let (target, period, start, used) = {
        let d = reserve.try_borrow_data()?;
        require!(stored_key(&d, FR_RELAYER) == *relayer.key, VpError::Account);
        (rd(&d, FR_TARGET), rd(&d, FR_PERIOD), rd(&d, FR_START), rd(&d, FR_USED))
    };
    check_relayer(relayer)?;
    let available = reserve.lamports().saturating_sub(rent(FEE_RESERVE_SIZE)?);
    // a negative clock reads as 0: the period never ends, at most one target in all (fails closed)
    let now = u64::try_from(Clock::get()?.unix_timestamp).unwrap_or(0);
    let (amount, start, used) = refill_step(target, relayer.lamports(), available, period, start, used, now);
    // Wait until an unfunded relayer can receive a rent-exempt balance.
    if amount == 0 || (relayer.lamports() == 0 && amount < rent(0)?) {
        return Ok(());
    }
    {
        let mut d = reserve.try_borrow_mut_data()?;
        wr(&mut d, FR_START, start);
        wr(&mut d, FR_USED, used);
    }
    move_lamports(reserve, relayer, amount)
}

/// [config, reserve (w), system]. The authority sets the refill period, in seconds within [REFILL_PERIOD_MIN,
/// REFILL_PERIOD_MAX]; the current period keeps its start and what it refilled. A reserve of the layout before D79 is
/// migrated first: the authority pays the rent of the 24 new bytes, which resize zero-fills (no period yet, nothing
/// refilled).
pub fn set_period<'info>(authority: &Ai<'info>, rem: &[Ai<'info>], period_secs: u64) -> Result<()> {
    require!(rem.len() == 3, VpError::Account);
    let (config, reserve, system) = (&rem[0], &rem[1], &rem[2]);
    authority_reserve(authority, config, reserve)?;
    require!(system.key == &system_program::ID, VpError::Account);
    require!((REFILL_PERIOD_MIN..=REFILL_PERIOD_MAX).contains(&period_secs), VpError::ConfigInvariant);
    if reserve.data_len() == FEE_RESERVE_SIZE_V1 {
        pay(authority, reserve, system, rent(FEE_RESERVE_SIZE)?.saturating_sub(rent(FEE_RESERVE_SIZE_V1)?))?;
        reserve.resize(FEE_RESERVE_SIZE)?;
    }
    wr(&mut reserve.try_borrow_mut_data()?, FR_PERIOD, period_secs);
    Ok(())
}

/// [config, reserve (w), treasury (w)]. The authority moves everything above the reserve's rent plus one target to
/// the treasury of this build (fee.rs TREASURY_AUTHORITY, the destination of the deposit fee without a reserve).
/// Either layout: a reserve installed before D79 may be swept before its migration.
pub fn sweep(authority: &Ai, rem: &[Ai]) -> Result<()> {
    require!(rem.len() == 3, VpError::Account);
    let (config, reserve, treasury) = (&rem[0], &rem[1], &rem[2]);
    authority_reserve(authority, config, reserve)?;
    require!(*treasury.key == crate::fee::TREASURY_AUTHORITY, VpError::Account);
    let target = rd(&reserve.try_borrow_data()?, FR_TARGET);
    let amount = sweep_amount(reserve.lamports(), rent(reserve.data_len())?, target);
    move_lamports(reserve, treasury, amount)
}
