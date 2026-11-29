//! One opt-in reserve for the public deposit fees of a net-envelope era.
use super::*;

pub(super) fn check(account: &Ai, era: u64) -> Result<()> {
    chk_key(account, &pda(&[S_FEE_RESERVE, &era.to_le_bytes()]).0, M_FEE_RESERVE, era)?;
    require!(account.data_len() == FEE_RESERVE_SIZE, VpError::Account);
    Ok(())
}

fn check_relayer(relayer: &Ai) -> Result<()> {
    require!(relayer.owner == &system_program::ID && relayer.data_is_empty() && !relayer.executable && relayer.key != &system_program::ID, VpError::Account);
    Ok(())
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
        wr32(&mut d, 16, &relayer.key.to_bytes());
        wr(&mut d, 48, target_lamports);
    }
    pay(authority, config, system, rent(CFG_FEE_RESERVE_SIZE)?.saturating_sub(config.lamports()))?;
    config.resize(CFG_FEE_RESERVE_SIZE)?;
    config.try_borrow_mut_data()?[CFG_SIZE..].copy_from_slice(M_FEE_RESERVE);
    Ok(())
}

/// [config, reserve (w), relayer (w)]. Every caller computes the same amount from live balances.
pub fn refill(rem: &[Ai]) -> Result<()> {
    require!(rem.len() == 3, VpError::Account);
    let (config, reserve, relayer) = (&rem[0], &rem[1], &rem[2]);
    let era = cfg_era(config)?;
    require!(config.data_len() == CFG_FEE_RESERVE_SIZE, VpError::Account);
    check(reserve, era)?;
    let d = reserve.try_borrow_data()?;
    require!(stored_key(&d, 16) == *relayer.key, VpError::Account);
    check_relayer(relayer)?;
    let shortfall = rd(&d, 48).saturating_sub(relayer.lamports());
    let available = reserve.lamports().saturating_sub(rent(FEE_RESERVE_SIZE)?);
    let amount = shortfall.min(available);
    // Wait until an unfunded relayer can receive a rent-exempt balance.
    if relayer.lamports() == 0 && amount < rent(0)? {
        return Ok(());
    }
    move_lamports(reserve, relayer, amount)
}
