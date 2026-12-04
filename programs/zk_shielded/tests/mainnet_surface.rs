//! [LEAN 2026-10-10] The instruction surface of the zk_shielded .so under test,
//! read from the binary itself in litesvm.
//!
//! P01_ZK_SO: the zk_shielded .so; P01_ZK_FLAVOR: `mainnet` for a build with
//! `--features mainnet`, `default` for the devnet build. Both are required: the
//! test never skips.
//!
//! Every instruction registered in src/lib.rs is sent with its discriminator
//! and no arguments. Anchor answers an unknown discriminator with
//! InstructionFallbackNotFound (101) before it reads anything else, and any
//! registered one with something else (a deserialization or account error). So
//! 101 means "not in this binary". The mainnet build must answer 101 to exactly
//! the instructions it gates out and dispatch the 21 vp_* it keeps; the default
//! build must dispatch all of them. vp_pause and vp_brake are also sent with
//! their D7 argument layout (2026-11-04) and with the layout before it.
use std::collections::BTreeSet;

use litesvm::LiteSVM;
use sha2::{Digest, Sha256};
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_instruction_error::InstructionError;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use solana_transaction_error::TransactionError;

/// The v2 value pool: in both builds.
const V2: [&str; 21] = [
    "vp_init_era", "vp_open_tree", "vp_deposit", "vp_deposit_envelope", "vp_deposit_envelope_prepaid", "vp_flush", "vp_checkpoint", "vp_stage_write", "vp_vjs",
    "vp_reserve", "vp_expire_reservation", "vp_expire_lease", "vp_pause", "vp_brake", "vp_config_propose",
    "vp_config_apply", "vp_init_fee_reserve", "vp_refill_relayer", "vp_transfer_config_authority",
    "vp_set_refill_period", "vp_sweep_fee_reserve",
];
/// Gated out of the mainnet build.
const OUT: [&str; 33] = [
    "initialize_pool", "init_denominated_pool", "resize_denominated_pool", "migrate_tree_depth",
    "migrate_pool_capacity", "init_pool_directory", "init_pool_era", "open_next_era", "init_denominated_pool_v3",
    "shield_denominated_v3", "unshield_denominated_stark_v3", "unshield_denominated_stark_v4",
    "unshield_denominated_stark_v4_relayed", "subscribe_private_stark", "subscribe_private_stark_v4",
    "pause_private_stark", "resume_private_stark", "sweep_fee_escrow", "transfer_denominated_stark_v3",
    "split_note_stark", "propose_authority_transfer", "accept_authority_transfer", "update_escrow_vk",
    "init_escrow_vk_data", "write_escrow_vk_data", "claim_period", "pause_normal", "resume_normal",
    "revoke_attestation", "check_compliance", "vp_migrate_v1", "vp_sweep_migrate", "vp_pause_convert",
];
const FALLBACK_NOT_FOUND: u32 = 101;
/// Anchor: the arguments do not deserialize.
const DID_NOT_DESERIALIZE: u32 = 102;
/// VpError::Account: the handler ran and found no config account.
const VP_ACCOUNT: u32 = 9100;
const GATE: &str = "#[cfg(not(feature = \"mainnet\"))] pub fn ";

fn disc(name: &str) -> [u8; 8] {
    Sha256::digest(format!("global:{name}").as_bytes())[..8].try_into().unwrap()
}

/// The registered instructions of src/lib.rs (outside the /* */ blocks of the
/// disabled ones), each with whether its line carries the mainnet gate.
fn registered() -> Vec<(String, bool)> {
    let mut out = vec![];
    let mut in_block = false;
    for line in include_str!("../src/lib.rs").lines() {
        let t = line.trim_start();
        if line.contains("/*") && !t.starts_with("//") {
            in_block = true;
        }
        if !in_block {
            let gated = t.starts_with(GATE);
            let rest = if gated { &t[GATE.len()..] } else { t.strip_prefix("pub fn ").unwrap_or("") };
            if line.starts_with("    ") && !line.starts_with("     ") && (gated || t.starts_with("pub fn ")) {
                let name: String = rest.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
                out.push((name, gated));
            }
        }
        if line.contains("*/") && !t.starts_with("//") {
            in_block = false;
        }
    }
    out
}

/// The id the crate declares (lane program 2026-12-01): an Anchor program answers every instruction sent to another id
/// with DeclaredProgramIdMismatch (4100), so a copied id (GbVM5, before the envelope line's 5oHDaf) tested nothing.
fn pool_id() -> Address {
    Address::new_from_array(zk_shielded::ID.to_bytes())
}

/// Some(code) when the instruction failed with Custom(code), None for any other outcome.
fn custom_code(svm: &mut LiteSVM, payer: &Keypair, data: Vec<u8>) -> Option<u32> {
    let ix = Instruction { program_id: pool_id(), accounts: vec![AccountMeta::new(payer.pubkey(), true)], data };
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
fn the_instruction_surface_of_the_binary() {
    let flavor = std::env::var("P01_ZK_FLAVOR").expect("P01_ZK_FLAVOR is `mainnet` or `default`");
    let mainnet = match flavor.as_str() {
        "mainnet" => true,
        "default" => false,
        f => panic!("P01_ZK_FLAVOR is `mainnet` or `default`, not `{f}`"),
    };

    // The lists above are the source's: every registered instruction is in
    // exactly one of them, and the gate sits on exactly the OUT ones.
    let reg = registered();
    let names: BTreeSet<&str> = reg.iter().map(|(n, _)| n.as_str()).collect();
    let listed: BTreeSet<&str> = V2.iter().chain(OUT.iter()).copied().collect();
    assert_eq!(reg.len(), V2.len() + OUT.len(), "registered: {reg:?}");
    assert_eq!(names, listed);
    for (n, gated) in &reg {
        assert_eq!(*gated, OUT.contains(&n.as_str()), "{n}: gate on its line = {gated}");
    }

    let path = std::env::var("P01_ZK_SO").expect("P01_ZK_SO names the zk_shielded .so");
    let so = std::fs::read(&path).unwrap();
    eprintln!("[so] zk_shielded {} bytes ({flavor})", so.len());
    let mut svm = LiteSVM::new().with_transaction_history(0);
    svm.add_program(pool_id(), &so).expect("add_program");
    eprintln!("[so] loaded at {}", pool_id());
    let payer = Keypair::new();
    svm.airdrop(&payer.pubkey(), 10_000_000_000).unwrap();

    // What "not in this binary" reads like: a discriminator no build registers.
    assert_eq!(custom_code(&mut svm, &payer, disc("no_such_instruction").to_vec()), Some(FALLBACK_NOT_FOUND));

    let mut wrong = vec![];
    for n in V2.iter().chain(OUT.iter()) {
        let absent = custom_code(&mut svm, &payer, disc(n).to_vec()) == Some(FALLBACK_NOT_FOUND);
        let want_absent = mainnet && OUT.contains(n);
        eprintln!("{n:40} {}", if absent { "absent" } else { "dispatched" });
        if absent != want_absent {
            wrong.push(format!("{n}: absent = {absent}, expected {want_absent}"));
        }
    }
    assert!(wrong.is_empty(), "{flavor} build: {wrong:#?}");

    // D7 (2026-11-04): vp_pause and vp_brake take a link and the other chain's head, 64 bytes. With them the call
    // reaches the handler (no config account: VpError::Account); the pre-D7 layouts (vp_pause 32 bytes, vp_brake 33
    // with its flag) no longer deserialize. vp_pause_convert (64 bytes) is dispatched in the default build only.
    let with = |n: &str, len: usize| {
        let mut d = disc(n).to_vec();
        d.extend(std::iter::repeat_n(7u8, len));
        d
    };
    for (n, old) in [("vp_pause", 32), ("vp_brake", 33)] {
        assert_eq!(custom_code(&mut svm, &payer, with(n, 64)), Some(VP_ACCOUNT), "{n}: 64 bytes of arguments");
        assert_eq!(custom_code(&mut svm, &payer, with(n, old)), Some(DID_NOT_DESERIALIZE), "{n}: the pre-D7 layout");
    }
    // D75 (lane program 2026-12-01): the envelope deposits in both builds, each with its own layout: face, fee and
    // X (48 bytes), and face, fee, credit and X (56 bytes, 64 with the discriminator)
    assert_eq!(custom_code(&mut svm, &payer, with("vp_deposit_envelope", 48)), Some(VP_ACCOUNT), "vp_deposit_envelope");
    assert_eq!(custom_code(&mut svm, &payer, with("vp_deposit_envelope_prepaid", 56)), Some(VP_ACCOUNT), "vp_deposit_envelope_prepaid");
    assert_eq!(with("vp_deposit_envelope_prepaid", 56).len(), 64);
    assert_eq!(custom_code(&mut svm, &payer, with("vp_deposit_envelope_prepaid", 48)), Some(DID_NOT_DESERIALIZE), "the prepaid deposit without its credit");
    // D79 (lane program 2026-12-03): the refill period takes its seconds (8 bytes), the sweep nothing; in both builds
    assert_eq!(custom_code(&mut svm, &payer, with("vp_set_refill_period", 8)), Some(VP_ACCOUNT), "vp_set_refill_period");
    assert_eq!(custom_code(&mut svm, &payer, with("vp_set_refill_period", 0)), Some(DID_NOT_DESERIALIZE), "vp_set_refill_period without its period");
    assert_eq!(custom_code(&mut svm, &payer, with("vp_sweep_fee_reserve", 0)), Some(VP_ACCOUNT), "vp_sweep_fee_reserve");
    let conv = custom_code(&mut svm, &payer, with("vp_pause_convert", 64));
    assert_eq!(conv, Some(if mainnet { FALLBACK_NOT_FOUND } else { VP_ACCOUNT }), "vp_pause_convert, {flavor}");

    // Audit 2026-12-04 (P-3): no Anchor IDL instruction in either build (Cargo.toml: no-idl in default and mainnet).
    // With them, IdlCreateBuffer then IdlCloseAccount take the rent of any pre-created zeroed account the program owns
    // (a nullifier tree, the queue, the checkpoint table before their init) and IdlCreate squats the canonical IDL
    // account. A no-idl build answers every instruction under the IDL tag with IdlInstructionStub before reading an
    // account; with the IDL compiled in, these calls (one account only) fail on their accounts instead.
    for (variant, args) in idl_variants() {
        let mut d = IDL_IX_TAG_LE.to_vec();
        d.push(variant);
        d.extend_from_slice(&args);
        assert_eq!(custom_code(&mut svm, &payer, d), Some(IDL_INSTRUCTION_STUB), "IDL instruction {variant} in the {flavor} build");
    }
    for s in [&b"IdlCreateBuffer"[..], &b"IdlCloseAccount"[..], &b"IdlCreateAccount"[..], &b"IdlSetAuthority"[..]] {
        assert!(!so.windows(s.len()).any(|w| w == s), "{flavor} build carries {:?}", std::str::from_utf8(s).unwrap());
    }
}

/// anchor-lang 0.32.1 src/idl.rs: IDL_IX_TAG 0x0a69e9a778bcf440, little endian in the instruction data.
const IDL_IX_TAG_LE: [u8; 8] = 0x0a69e9a778bcf440u64.to_le_bytes();
/// anchor-lang 0.32.1 src/error.rs: ErrorCode::IdlInstructionStub.
const IDL_INSTRUCTION_STUB: u32 = 1000;

/// Every IdlInstruction variant (anchor-lang 0.32.1 src/idl.rs, borsh) with arguments of its layout: Create { data_len },
/// CreateBuffer, Write { data }, SetBuffer, SetAuthority { new_authority }, Close, Resize { data_len }.
fn idl_variants() -> Vec<(u8, Vec<u8>)> {
    vec![
        (0, 64u64.to_le_bytes().to_vec()),
        (1, vec![]),
        (2, [&4u32.to_le_bytes()[..], &[1u8, 2, 3, 4][..]].concat()),
        (3, vec![]),
        (4, vec![9u8; 32]),
        (5, vec![]),
        (6, 64u64.to_le_bytes().to_vec()),
    ]
}
