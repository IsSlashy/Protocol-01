//! CPI forwarder (WP8 test helper, 2026-10-04). Accounts: [0] the callee
//! program, [1..] the callee instruction's accounts with their signer and
//! writable flags. Data: the callee instruction's data, unchanged. It checks
//! nothing and is never deployed. With no account it does nothing.

#![allow(unexpected_cfgs)]

use solana_program::account_info::AccountInfo;
use solana_program::entrypoint::ProgramResult;
use solana_program::instruction::{AccountMeta, Instruction};
use solana_program::program::invoke;
use solana_program::pubkey::Pubkey;

solana_program::entrypoint!(process);

pub fn process(_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    // No account: a no-op (the tests' stand-in at the Ed25519 precompile address,
    // whose signature check the harness runs on the host).
    let Some((callee, rest)) = accounts.split_first() else {
        return Ok(());
    };
    let metas = rest
        .iter()
        .map(|a| if a.is_writable { AccountMeta::new(*a.key, a.is_signer) } else { AccountMeta::new_readonly(*a.key, a.is_signer) })
        .collect();
    let ix = Instruction { program_id: *callee.key, accounts: metas, data: data.to_vec() };
    let mut infos = rest.to_vec();
    infos.push(callee.clone());
    invoke(&ix, &infos)
}
