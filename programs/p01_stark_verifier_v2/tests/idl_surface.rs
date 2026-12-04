//! Audit 2026-12-04 (P-3): the verifier .so under test carries no Anchor IDL instruction (Cargo.toml: `no-idl` in the
//! default features). With them, the first caller of IdlCreate becomes the authority of the program's canonical IDL
//! account and can publish attacker-chosen instruction names for this closed-source program, and IdlCreateBuffer then
//! IdlCloseAccount would take the rent of any pre-created zeroed account the program owns.
//!
//! A `no-idl` build answers every instruction under the IDL tag with IdlInstructionStub (1000) before it reads an
//! account; a build with the IDL compiled in fails these one-account calls on their accounts instead. The .so is the
//! one the other suites load (P01_SBF_OUT_DIR, else target/sbf-litesvm/deploy), so this test never skips.
use std::path::PathBuf;
use std::str::FromStr;

use litesvm::LiteSVM;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_instruction_error::InstructionError;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use solana_transaction_error::TransactionError;

/// anchor-lang 0.32.1 src/idl.rs: IDL_IX_TAG 0x0a69e9a778bcf440, little endian in the instruction data.
const IDL_IX_TAG_LE: [u8; 8] = 0x0a69e9a778bcf440u64.to_le_bytes();
/// anchor-lang 0.32.1 src/error.rs: ErrorCode::IdlInstructionStub.
const IDL_INSTRUCTION_STUB: u32 = 1000;
/// anchor-lang 0.32.1 src/error.rs: ErrorCode::InstructionFallbackNotFound, what an unknown discriminator gets.
const FALLBACK_NOT_FOUND: u32 = 101;

fn verifier_id() -> Address {
    Address::from_str("DpqfTShwGBKQVe21EDHpg6rxkWsMYVVmbMUuK33nnAJN").unwrap()
}

fn so_path() -> PathBuf {
    let dir = match std::env::var("P01_SBF_OUT_DIR") {
        Ok(d) => PathBuf::from(d),
        Err(_) => PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/sbf-litesvm/deploy"),
    };
    dir.join("p01_stark_verifier_v2.so")
}

/// Some(code) when the instruction failed with Custom(code), None for any other outcome.
fn custom_code(svm: &mut LiteSVM, payer: &Keypair, data: Vec<u8>) -> Option<u32> {
    let ix = Instruction { program_id: verifier_id(), accounts: vec![AccountMeta::new(payer.pubkey(), true)], data };
    svm.expire_blockhash();
    let tx = Transaction::new(&[payer], Message::new(&[ix], Some(&payer.pubkey())), svm.latest_blockhash());
    match svm.send_transaction(tx) {
        Err(e) => match e.err {
            TransactionError::InstructionError(0, InstructionError::Custom(c)) => Some(c),
            _ => None,
        },
        Ok(_) => None,
    }
}

#[test]
fn the_verifier_binary_has_no_idl_instruction() {
    let path = so_path();
    let so = std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    eprintln!("[so] p01_stark_verifier_v2 {} bytes", so.len());
    let mut svm = LiteSVM::new().with_transaction_history(0);
    svm.add_program(verifier_id(), &so).expect("add_program");
    let payer = Keypair::new();
    svm.airdrop(&payer.pubkey(), 10_000_000_000).unwrap();

    // the program answers at all: a discriminator nobody registers
    let mut unknown = IDL_IX_TAG_LE.to_vec();
    unknown[0] ^= 0xff;
    assert_eq!(custom_code(&mut svm, &payer, unknown), Some(FALLBACK_NOT_FOUND));

    // every IdlInstruction variant (borsh): Create { data_len }, CreateBuffer, Write { data }, SetBuffer,
    // SetAuthority { new_authority }, Close, Resize { data_len }
    let variants: [(u8, Vec<u8>); 7] = [
        (0, 64u64.to_le_bytes().to_vec()),
        (1, vec![]),
        (2, [&4u32.to_le_bytes()[..], &[1u8, 2, 3, 4][..]].concat()),
        (3, vec![]),
        (4, vec![9u8; 32]),
        (5, vec![]),
        (6, 64u64.to_le_bytes().to_vec()),
    ];
    for (variant, args) in variants {
        let mut d = IDL_IX_TAG_LE.to_vec();
        d.push(variant);
        d.extend_from_slice(&args);
        assert_eq!(custom_code(&mut svm, &payer, d), Some(IDL_INSTRUCTION_STUB), "IDL instruction {variant}");
    }
    for s in [&b"IdlCreateBuffer"[..], &b"IdlCloseAccount"[..], &b"IdlCreateAccount"[..], &b"IdlSetAuthority"[..]] {
        assert!(!so.windows(s.len()).any(|w| w == s), "the verifier build carries {:?}", std::str::from_utf8(s).unwrap());
    }
}
