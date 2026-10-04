//! Test-only stand-in for the pool at zk_shielded's address (litesvm only).
//!
//! Instruction data: [op] ++ the verifier instruction's data. Accounts: the
//! verifier program, then the verifier instruction's accounts in order.
//! op 0: invoke_signed with the consumer PDA as signer (the pool's CPI).
//! op 1: invoke without the PDA's signature (a forged consumer).
//! The verifier's return data is set again as this program's return data.

use solana_program::account_info::AccountInfo;
use solana_program::entrypoint::ProgramResult;
use solana_program::instruction::{AccountMeta, Instruction};
use solana_program::program::{get_return_data, invoke, invoke_signed, set_return_data};
use solana_program::program_error::ProgramError;
use solana_program::pubkey::Pubkey;

pub const CONSUMER_SEED: &[u8] = b"p01v2-consumer";

solana_program::entrypoint!(process);

fn process(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let (op, rest) = data.split_first().ok_or(ProgramError::InvalidInstructionData)?;
    let (verifier, accs) = accounts.split_first().ok_or(ProgramError::NotEnoughAccountKeys)?;
    let (consumer, bump) = Pubkey::find_program_address(&[CONSUMER_SEED], program_id);
    let signed = *op != 1;
    let metas: Vec<AccountMeta> = accs
        .iter()
        .map(|a| AccountMeta {
            pubkey: *a.key,
            is_signer: a.is_signer || (signed && *a.key == consumer),
            is_writable: a.is_writable,
        })
        .collect();
    let ix = Instruction { program_id: *verifier.key, accounts: metas, data: rest.to_vec() };
    if signed {
        invoke_signed(&ix, accounts, &[&[CONSUMER_SEED, &[bump]]])?;
    } else {
        invoke(&ix, accounts)?;
    }
    if let Some((_, rd)) = get_return_data() {
        set_return_data(&rd);
    }
    Ok(())
}
