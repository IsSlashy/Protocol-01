//! [WP8] The v2 value pool (SPEC-DELTA-V2-VALUE sections 6 and 7), upgraded
//! in place into zk_shielded next to the live v1 pools. Accounts are raw byte
//! layouts (offsets below); instructions are in `ix.rs`, the SHA-256 indexed
//! nullifier tree in `nft.rs`, the Poseidon2 commitment-tree crank in `ctree.rs`.

pub mod ctree;
pub mod ix;
pub mod nft;

use anchor_lang::prelude::*;

#[error_code(offset = 9100)]
pub enum VpError {
    #[msg("value pool: account owner, magic, era or address mismatch")]
    Account, // 9100
    #[msg("value pool: tree index mismatch")]
    TreeIndex,
    #[msg("value pool: configuration invariant broken")]
    ConfigInvariant,
    #[msg("value pool: value at or above 2^40")]
    ValueBound,
    #[msg("value pool: deposits paused")]
    Paused,
    #[msg("value pool: door not in the door set")]
    Door, // 9105
    #[msg("value pool: one deposit per transaction, top level only")]
    OneDeposit,
    #[msg("value pool: non-canonical field element")]
    NonCanonical,
    #[msg("value pool: TVL cap of the stage exceeded")]
    TvlCap,
    #[msg("value pool: commitment queue full")]
    QueueFull,
    #[msg("value pool: tree full and next tree not open")]
    NextTreeNotOpen, // 9110
    #[msg("value pool: open_tree refused")]
    OpenTree,
    #[msg("value pool: nothing to flush")]
    NothingToFlush,
    #[msg("value pool: checkpoint too early")]
    CheckpointEarly,
    #[msg("value pool: checkpoint refused while a closed tree drains")]
    CheckpointDraining,
    #[msg("value pool: checkpoint row missing or not the proof's epoch")]
    Row, // 9115
    #[msg("value pool: root is not the checkpoint root of the proof's epoch")]
    Root,
    #[msg("value pool: t_lo, t_hi or the slot window")]
    Window,
    #[msg("value pool: B_dep or B_exit not the pinned bound")]
    Bound,
    #[msg("value pool: V_min, C_note, fee or asset not the configured value")]
    Pinned,
    #[msg("value pool: PK not zero with the claims switch off")]
    PkSwitch, // 9120
    #[msg("value pool: nf_1 equals nf_2")]
    SameNullifier,
    #[msg("value pool: nullifier witness root unknown (rule 1)")]
    StaleRoot,
    #[msg("value pool: low leaf changed after the witness (rule 2)")]
    LowLeafChanged,
    #[msg("value pool: low leaf at or above next_index (rule 3)")]
    EmptySlot,
    #[msg("value pool: low leaf not a member of the current root")]
    NotMember, // 9125
    #[msg("value pool: nullifier not in the low leaf's gap (spent)")]
    NotInGap,
    #[msg("value pool: v_out out of range or off the grid")]
    VOut,
    #[msg("value pool: exit recipient is an era account")]
    Recipient,
    #[msg("value pool: ext mismatch")]
    Ext,
    #[msg("value pool: turnstile exceeded")]
    Turnstile, // 9130
    #[msg("value pool: payout limit of the epoch exceeded")]
    LimitOut,
    #[msg("value pool: fee budget of the epoch exceeded")]
    LimitFee,
    #[msg("value pool: compute-budget instructions not the fixed values")]
    ComputeBudget,
    #[msg("value pool: vault or fee pot below its floor")]
    Floor,
    #[msg("value pool: verifier CPI accounts or return data")]
    Verifier, // 9135
    #[msg("value pool: wrong pause preimage")]
    PausePreimage,
    #[msg("value pool: configuration change before its delay or none pending")]
    ConfigDelay,
    #[msg("value pool: stage")]
    Stage,
    #[msg("value pool: authority")]
    Authority,
    #[msg("value pool: era closed to deposits")]
    EraClosed, // 9140
    #[msg("value pool: nullifier tree full")]
    NfFull,
    #[msg("value pool: migration PDA, era or recipient mismatch")]
    MigrateRecipient, // 9142
    #[msg("value pool: migrate_v1 takes the 0.1, 1 and 10 SOL native-SOL v1 pools only")]
    MigratePool,
    #[msg("value pool: migration PDA holds less than 99,500,000 lamports")]
    SweepLow,
    #[msg("value pool: migration cap of the epoch exceeded")]
    MigCap, // 9145
    #[msg("value pool: PK is not zero and no Ed25519 precompile instruction verifies PK over the statement digest")]
    ClaimSig, // 9146
    #[msg("value pool: nullifier reserved by a live reservation")]
    Reserved, // 9147
    #[msg("value pool: nullifier reservation missing, not the submitter's, or not expired")]
    Reservation, // 9148
    #[msg("value pool: spends stopped by the emergency brake until its end time")]
    SpendBrake, // 9149
    #[msg("value pool: brake refused (a clock that is not a unix time: negative, or past 2^63 - 1 with the brake)")]
    BrakeState, // 9150
    #[msg("value pool: the deposit fee differs from the signed quote")]
    DepositFeeChanged, // 9151
    #[msg("value pool: the envelope deposit credit differs from the signed quote")]
    DepositCreditChanged, // 9152
    #[msg("value pool: fee reserve installed before the refill cap (D79): vp_set_refill_period migrates it")]
    ReserveLayout, // 9153
}

// ---- magics ----
pub const M_CFG: &[u8; 8] = b"P1V2CFG\0";
pub const M_VLT: &[u8; 8] = b"P1V2VLT\0";
pub const M_POT: &[u8; 8] = b"P1V2POT\0";
pub const M_QUE: &[u8; 8] = b"P1V2QUE\0";
pub const M_CKP: &[u8; 8] = b"P1V2CKP\0";
pub const M_TRE: &[u8; 8] = b"P1V2TRE\0";
pub const M_NFT: &[u8; 8] = b"P1V2NFT\0";
pub const M_ACC: &[u8; 8] = b"P1V2ACC\0";
pub const M_STG: &[u8; 8] = b"P1V2STG\0";
pub const M_FEE_RESERVE: &[u8; 8] = b"P1V2FEE\0";

// ---- seeds ----
pub const S_CFG: &[u8] = b"p01v2-config";
pub const S_VLT: &[u8] = b"p01v2-vault";
pub const S_POT: &[u8] = b"p01v2-pot";
pub const S_ACC: &[u8] = b"p01v2-acc";
pub const S_TRE: &[u8] = b"p01v2-tree";
pub const S_STG: &[u8] = b"p01v2-stage";
pub const S_FEE_RESERVE: &[u8] = b"p01v2-fee-reserve";
pub const S_CONSUMER: &[u8] = b"p01v2-consumer";

/// p01_stark_verifier_v2 (wp6-interface).
pub const VERIFIER_V2: Pubkey = pubkey!("EPxd3hsCPTbyXf5LoDxTz9sd7Tky32oAfP3dgJJUFcmu");
pub const CIRCUIT_VJS: u16 = 8;

// ---- params block P: 32 x u64 ----
pub const P_ASSET: usize = 0;
pub const P_F: usize = 1;
pub const P_CNOTE: usize = 2;
pub const P_VMIN: usize = 3;
pub const P_VEXIT: usize = 4;
pub const P_KAPPA: usize = 5;
pub const P_BOND: usize = 6;
pub const P_LEASE: usize = 7;
pub const P_DDEP: usize = 8;
pub const P_DEXIT: usize = 9;
pub const P_K: usize = 10;
pub const P_E: usize = 11;
pub const P_W: usize = 12;
pub const P_LOUT: usize = 13;
pub const P_LFEE: usize = 14;
pub const P_TVL: usize = 15;
pub const P_DELAY: usize = 16;
pub const P_CULIM: usize = 17;
pub const P_CUPRICE: usize = 18;
pub const P_MIGCAP: usize = 19;
pub const P_CLAIMS: usize = 20;
pub const P_NDOORS: usize = 21;
pub const P_DOORS: usize = 22;
pub const N_PARAMS: usize = 32;

// ---- config (888 bytes) ----
pub const CFG_SIZE: usize = 920;
/// Only installation of the fee reserve extends the configuration with its eight-byte marker.
pub const CFG_FEE_RESERVE_SIZE: usize = CFG_SIZE + 8;
/// Fee reserve layout (D79, founder 2026-12-01 "cap + sweep"): magic, era, immutable relayer pubkey, immutable liquid
/// funding target, then the refill period in seconds, the unix time its current period started (0: none yet) and the
/// lamports refilled in that period. The length is the version: a reserve installed before D79 has the first four
/// fields only (FEE_RESERVE_SIZE_V1); deposits still pay into it and the authority may sweep it, but refill waits
/// until vp_set_refill_period migrates it.
pub const FEE_RESERVE_SIZE: usize = 80;
pub const FEE_RESERVE_SIZE_V1: usize = 56;
pub const FR_RELAYER: usize = 16;
pub const FR_TARGET: usize = 48;
pub const FR_PERIOD: usize = 56;
pub const FR_START: usize = 64;
pub const FR_USED: usize = 72;
/// D79 (a): at most one target of refills per period. One day by default: the crank's own refill cap is daily
/// (server/crank.ts maxPerDayLamports), the relayer gets its rent advance back in the same payment and earns about
/// 214,062 lamports per payment (BUDGET-LANCEMENT-2026-12-01, devnet sample of 2026-11-29), so honest refills are rare,
/// and a leaked relayer key takes at most one target a day while monitoring notices and the authority sweeps.
pub const REFILL_PERIOD_DEFAULT: u64 = 86_400;
/// The bounds vp_set_refill_period accepts: one hour to 30 days (P_DELAY_MAX).
pub const REFILL_PERIOD_MIN: u64 = 3_600;
pub const REFILL_PERIOD_MAX: u64 = P_DELAY_MAX;
pub const C_AUTH: usize = 16;
pub const C_P: usize = 48;
pub const C_PEND: usize = 304;
/// When the pending configuration change (C_PEND) may be applied: a unix time in seconds since D5 (2026-11-04),
/// `Clock::unix_timestamp` at the proposal + P_DELAY; 0 when none is pending. Same word as the former
/// C_PEND_SLOT (offset 560). A value below PEND_AT_MIN is never applied: it is a slot written by the code before
/// D5, and read as a unix time it would already be due.
pub const C_PEND_AT: usize = 560;
/// The smallest plausible apply time: 2026-01-01T00:00:00Z. No proposal of this code predates it, and slot numbers
/// stay below it for years (devnet 518,393,453 at 2026-11-04T00:18Z, about 360,600 more a day; mainnet 465,083,223
/// at 2026-11-03T23:27Z, about 403,000 a day): a pre-D5 pending slot is never applied, only replaced.
pub const PEND_AT_MIN: u64 = 1_767_225_600;
/// The largest P_DELAY validate_params accepts: 30 days in seconds. Without a bound, a P_DELAY close to 2^64
/// would make every later proposal overflow (overflow-checks are on in release) and freeze the config for the era.
pub const P_DELAY_MAX: u64 = 2_592_000;
/// The commitment to the two hash chains (D7, 2026-11-04): SHA-256(PAUSE_TAG || pause_head || brake_head), where
/// pause_head is the deposit pause chain's head (`vp_pause`) and brake_head the spend brake chain's (`vp_brake`).
/// A link of one chain opens only that chain's instruction, and the other head is pinned by the commitment, so a
/// copied, front-run or leaked link can only cause the effect its own instruction has on the state at landing.
/// `vp_init_era` takes the commitment, computed off-chain from the two heads.
pub const C_PAUSE_HEAD: usize = 568;
/// The domain tag of the commitment. The committed message is PAUSE_TAG.len() + 64 = 82 bytes, never 32: a 32-byte
/// value whose hash equals a commitment would be a SHA-256 collision between messages of different lengths.
pub const PAUSE_TAG: &[u8] = b"p01v2-pause-commit";

/// SHA-256(PAUSE_TAG || pause_head || brake_head).
pub fn pause_commit(pause_head: &[u8; 32], brake_head: &[u8; 32]) -> [u8; 32] {
    solana_sha256_hasher::hashv(&[PAUSE_TAG, &pause_head[..], &brake_head[..]]).to_bytes()
}

/// One u64 holding two states (2026-11-03, no layout change): bit 0 = deposits paused (`vp_pause` toggles it);
/// bits 1..63 = the unix time, in seconds, at which the spend brake ends (`vp_brake`), 0 when it was never
/// engaged. Every value a deployed config holds before this change (0 or 1) reads as "brake never engaged".
pub const C_PAUSED: usize = 600;
/// Bit 0 of C_PAUSED: deposits, migrate_v1 and sweep_migrate are refused while it is set.
pub const DEPOSITS_PAUSED: u64 = 1;
/// Duration of one engagement of the spend brake, in seconds of the cluster clock (`Clock::unix_timestamp`):
/// 48 hours. Decision D5 of 2026-11-04: a duration meant in human time counts in unix seconds, not slots
/// (mainnet slots measured 214.4 ms on 2026-11-03 where a slot count sized at 400 ms would have lasted 25.7 h).
/// The brake stops every VJS (payments, claims, exits) so that a soundness bug can be stopped faster than any
/// upgrade path allows; it ends on its own at its end time, and a new engagement waits BRAKE_SECS after the
/// previous end, so a leaked brake chain can stop spends at most half of the time.
pub const BRAKE_SECS: u64 = 172_800;

/// The unix time, in seconds, at which the spend brake ends (0 = never engaged).
pub fn brake_end(paused_word: u64) -> u64 {
    paused_word >> 1
}

/// The time a brake decision reads: `Clock::unix_timestamp` in seconds, or None for a negative timestamp, which
/// every brake decision refuses (BrakeState) instead of reading it as a time.
pub fn brake_now(unix_timestamp: i64) -> Option<u64> {
    u64::try_from(unix_timestamp).ok()
}

/// Whether the spend brake stops spends at `unix_timestamp`; None (refused) for a negative timestamp.
pub fn brake_active(paused_word: u64, unix_timestamp: i64) -> Option<bool> {
    let now = brake_now(unix_timestamp)?;
    Some(now < brake_end(paused_word))
}

/// What one `vp_brake` call did (D7: the state alone decides, the call carries no flag).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BrakeStep {
    /// free (never engaged, or the cooldown is over): engaged for BRAKE_SECS
    Engage,
    /// engaged: released now (the cooldown starts now)
    Release,
    /// in the cooldown: no change (the link is consumed all the same)
    Cooldown,
}

/// The C_PAUSED word after one `vp_brake` call at `unix_timestamp`, and what the call did. None only for a clock
/// that is not a time (negative, or an end past 2^63 - 1): the program refuses those with BrakeState. A valid
/// link is never refused for a state reason (D7).
pub fn brake_step(paused_word: u64, unix_timestamp: i64) -> Option<(u64, BrakeStep)> {
    let now = brake_now(unix_timestamp)?;
    let end = brake_end(paused_word);
    let dep = paused_word & DEPOSITS_PAUSED;
    if now < end {
        return Some(((now << 1) | dep, BrakeStep::Release));
    }
    if end != 0 && now < end.checked_add(BRAKE_SECS)? {
        return Some((paused_word, BrakeStep::Cooldown));
    }
    let new_end = now.checked_add(BRAKE_SECS)?;
    if new_end >= 1u64 << 63 {
        return None;
    }
    Some(((new_end << 1) | dep, BrakeStep::Engage))
}
pub const C_TOTAL_IN: usize = 608;
pub const C_TOTAL_OUT: usize = 624;
pub const C_LIM_EPOCH: usize = 640;
pub const C_LIM_PAY: usize = 648;
pub const C_LIM_FEE: usize = 656;
pub const C_CUR_TREE: usize = 664;
pub const C_OPEN_TREES: usize = 672;
pub const C_LAST_CP: usize = 680;
pub const C_CP_COUNT: usize = 688;
pub const C_VAULT: usize = 696;
pub const C_POT: usize = 728;
pub const C_QUEUE: usize = 760;
pub const C_CPT: usize = 792;
pub const C_ACC: usize = 824;
pub const C_MIG_EPOCH: usize = 856;
pub const C_MIG_IN: usize = 864;
pub const C_V1_INFLOW: usize = 872;
pub const C_CLOSED: usize = 880;
/// Treasury share of F per VJS, lamports (founder 2026-10-04 point 19): 0 at launch, changed only through
/// vp_config_propose then vp_config_apply after the delay, with the parameter block.
pub const C_TSHARE: usize = 888;
pub const C_TSHARE_PEND: usize = 896;
/// Treasury fee on every v2 deposit, basis points (founder 2026-10-04 points 30 and 34): written at init_era,
/// changed only through vp_config_propose then vp_config_apply after the delay, bounded by DEPOSIT_FEE_BPS_MAX.
pub const C_DFEE: usize = 904;
pub const C_DFEE_PEND: usize = 912;
/// Hard upper bound of the deposit fee: 5 %.
pub const DEPOSIT_FEE_BPS_MAX: u64 = 500;

pub const VLT_SIZE: usize = 16;
pub const POT_SIZE: usize = 24;
pub const POT_SURPLUS: usize = 16;

// ---- queue ----
pub const Q_CAP: u64 = 1024;
pub const Q_HEAD: usize = 16;
pub const Q_TAIL: usize = 24;
pub const Q_BOUNDARY: usize = 32;
pub const Q_BTREE: usize = 40;
pub const Q_CAPF: usize = 48;
pub const Q_ENTRIES: usize = 64;
pub const Q_ENTRY: usize = 40;
pub const Q_SIZE: usize = Q_ENTRIES + Q_ENTRY * Q_CAP as usize; // 41,024

// ---- checkpoint table ----
pub const CK_ROWS: usize = 16;
pub const CK_BASE: usize = 32;
pub const CK_ROW: usize = 64;
pub const fn ck_size(rows: usize) -> usize {
    CK_BASE + CK_ROW * rows
}

// ---- tree state (1,168) ----
pub const T_SIZE: usize = 1168;
pub const T_G: usize = 16;
pub const T_NFT: usize = 24;
pub const T_ASSIGNED: usize = 56;
pub const T_LEAVES: usize = 64;
pub const T_ROOT_COUNT: usize = 72;
pub const T_ROOT: usize = 80;
pub const T_FRONTIER: usize = 112; // 22 x 32
pub const T_PHASE: usize = 816;
pub const T_BSTART: usize = 824;
pub const T_BK: usize = 832;
pub const T_FOLDED: usize = 840;
pub const T_CLIMB: usize = 848;
pub const T_NODE: usize = 856;
pub const T_STACK: usize = 888; // 6 x 32
pub const T_CLOSED: usize = 1080;
pub const T_FINAL: usize = 1088;
pub const T_FCOUNT: usize = 1096;
pub const T_FROOT: usize = 1104;
pub const T_FSLOT: usize = 1136;

pub const TREE_POSITIONS: u64 = 1 << 22;

// ---- accumulator (2,624) ----
pub const A_SIZE: usize = 2624;
pub const A_ACC: usize = 16;
pub const A_INDEX: usize = 48;
pub const A_SNAP_HEAD: usize = 56;
pub const A_SNAPS: usize = 64;

// ---- stage ----
pub const STG_SIZE: usize = 4096;
pub const STG_SUB: usize = 16;
pub const STG_LEN: usize = 48;
pub const STG_PAYLOAD: usize = 56;

// ---- verifier buffer ----
/// The verifier v2 buffer of profile V61 (F_p^4, lane ext4): header 64 + the
/// 230,144-byte proof + two 1,344-byte records (compact-v2
/// `envelope::buffer_account_bytes::<ProfileV61>()`, `buf_record`).
pub const BUF_SIZE: usize = 232_896;
pub const BUF_REC0: usize = 230_208;
pub const BUF_REC1: usize = 231_552;
pub const REC_LEN: usize = 1_344;
/// Receipts of one flow before the aggregation: 16 fragments + 4 phase-2
/// parts (p01_stark_verifier_v2 NUM_RECEIPTS, profile V61). expire_lease
/// forwards at most these.
pub const N_RCPT: usize = 20;
/// D12 (founder 2026-11-04, lane ext4-2): the receipt accounts the pool
/// transaction names and forwards to finalize: the ONE aggregate receipt, for
/// payments and claims alike.
pub const N_AGG: usize = 1;

// ---- WP10c nullifier reservation: PDA [S_RES, era u64le, nf value (32)], owner zk_shielded ----
pub const M_RES: &[u8; 8] = b"P1V2RES\0";
pub const S_RES: &[u8] = b"p01v2-nfres";
/// magic 8, era 8, payer 32, expiry slot 8, bond 8, bump 1, pad 7
pub const RES_SIZE: usize = 72;
pub const R_PAYER: usize = 16;
pub const R_EXPIRY: usize = 48;
pub const R_BOND: usize = 56;
pub const R_BUMP: usize = 64;
/// the bond a reservation holds, forfeited to the fee pot when it expires unused
pub const RES_BOND_LAMPORTS: u64 = 1_000_000;

pub const KAPPA: u64 = 469;
pub const RENT_EMPTY: u64 = 890_880;
pub const DEPOSIT_COST: u64 = 5_469;
pub const EXIT_GRID: u64 = 100_000;
pub const V40: u64 = 1 << 40;
pub const GL_P: u64 = 0xFFFF_FFFF_0000_0001;

#[inline]
pub fn rd(d: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(d[o..o + 8].try_into().unwrap())
}
#[inline]
pub fn wr(d: &mut [u8], o: usize, v: u64) {
    d[o..o + 8].copy_from_slice(&v.to_le_bytes());
}
#[inline]
pub fn rd128(d: &[u8], o: usize) -> u128 {
    u128::from_le_bytes(d[o..o + 16].try_into().unwrap())
}
#[inline]
pub fn wr128(d: &mut [u8], o: usize, v: u128) {
    d[o..o + 16].copy_from_slice(&v.to_le_bytes());
}
#[inline]
pub fn rd32(d: &[u8], o: usize) -> [u8; 32] {
    d[o..o + 32].try_into().unwrap()
}
#[inline]
pub fn wr32(d: &mut [u8], o: usize, v: &[u8; 32]) {
    d[o..o + 32].copy_from_slice(v);
}
pub fn rd_params(d: &[u8], o: usize) -> [u64; N_PARAMS] {
    core::array::from_fn(|i| rd(d, o + 8 * i))
}
pub fn wr_params(d: &mut [u8], o: usize, p: &[u64; N_PARAMS]) {
    for (i, v) in p.iter().enumerate() {
        wr(d, o + 8 * i, *v);
    }
}

/// The exit minimum a fee F requires: the smallest 0.0001 SOL grid value
/// strictly above F + the rent-exempt minimum (SD 7.6 G1).
pub fn v_exit_for(f: u64) -> u64 {
    ((f + RENT_EMPTY) / EXIT_GRID + 1) * EXIT_GRID
}

/// The door set a fee and a note minimum require: the 1-2-5 series from the
/// smallest value strictly above F + V_min + the deposit cost up to 5 SOL (G3).
pub fn doors_for(f: u64, v_min: u64) -> ([u64; 10], usize) {
    let floor = f + v_min + DEPOSIT_COST;
    let mut out = [0u64; 10];
    let mut n = 0;
    let mut p10 = 1_000u64;
    while p10 <= 1_000_000_000 {
        for m in [1u64, 2, 5] {
            let v = m * p10;
            if v > floor && v <= 5_000_000_000 && n < 10 {
                out[n] = v;
                n += 1;
            }
        }
        p10 *= 10;
    }
    (out, n)
}

// Both envelope profiles use the existing ten-entry table and keep unused entries zero.
const LEGACY_ENVELOPE_DOORS: [u64; 10] = [
    1_000_000_000, 5_000_000_000, 10_000_000_000, 20_000_000_000,
    50_000_000_000, 100_000_000_000, 0, 0, 0, 0,
];
const ENVELOPE_DOORS_9: [u64; 10] = [
    1_000_000_000, 2_000_000_000, 3_000_000_000, 4_000_000_000, 5_000_000_000,
    10_000_000_000, 20_000_000_000, 50_000_000_000, 100_000_000_000, 0,
];
fn net_envelope_doors(p: &[u64; N_PARAMS]) -> bool {
    p[P_NDOORS] == 9 && p[P_DOORS..] == ENVELOPE_DOORS_9
}
fn envelope_doors(p: &[u64; N_PARAMS]) -> bool {
    (p[P_NDOORS] == 6 && p[P_DOORS..] == LEGACY_ENVELOPE_DOORS) || net_envelope_doors(p)
}
/// The largest envelope face, 100 SOL. An envelope era's note cap is this plus the credit its deposits carry.
const ENVELOPE_FACE_CAP: u64 = 100_000_000_000;
/// D75: what an envelope deposit credits beyond its face: F in a door + F era (cap 100 SOL + F, either profile),
/// 3F in a door + 3F era (cap 100 SOL + 3F, nine doors only, validate_params). None outside an envelope profile.
fn envelope_prepaid(p: &[u64; N_PARAMS]) -> Option<u64> {
    if envelope_doors(p) { p[P_CNOTE].checked_sub(ENVELOPE_FACE_CAP) } else { None }
}

/// Every invariant of SD 7.5 and 7.6 on a parameter block. `era_vmin` is the
/// era's fixed note minimum (None when the era opens).
pub fn validate_params(p: &[u64; N_PARAMS], era_vmin: Option<u64>) -> Result<()> {
    require!(p[P_F] < V40 && p[P_CNOTE] < V40 && p[P_VMIN] < V40, VpError::ValueBound);
    require!(p[P_KAPPA] == KAPPA, VpError::ConfigInvariant);
    require!(p[P_VEXIT] == v_exit_for(p[P_F]), VpError::ConfigInvariant);
    require!(p[P_VMIN] >= p[P_F] + p[P_VEXIT], VpError::ConfigInvariant);
    require!(p[P_VMIN] % 10_000 == 0 && p[P_VMIN] <= p[P_CNOTE], VpError::ConfigInvariant);
    if let Some(vm) = era_vmin {
        require!(p[P_VMIN] == vm, VpError::ConfigInvariant);
    }
    if envelope_doors(p) {
        // D75: the cap is 100 SOL + F (door + F), or 100 SOL + 3F (door + 3F) with the nine doors only
        require!(p[P_ASSET] == 0 && p[P_F] == 650_000
            && (p[P_CNOTE] == ENVELOPE_FACE_CAP + p[P_F] || (p[P_CNOTE] == ENVELOPE_FACE_CAP + 3 * p[P_F] && net_envelope_doors(p)))
            && p[P_CLAIMS] == 1 && p[P_DOORS] > p[P_F] + p[P_VMIN] + DEPOSIT_COST,
            VpError::ConfigInvariant);
    } else {
        let (doors, n) = doors_for(p[P_F], p[P_VMIN]);
        require!(n > 0 && p[P_NDOORS] == n as u64 && p[P_DOORS..] == doors, VpError::ConfigInvariant);
    }
    // WP10c (founder point 51): a window of two or three checkpoints (3 at launch: one missed checkpoint of the crank
    // no longer expires an edge proof)
    require!(p[P_E] > 0 && (p[P_W] == 2 * p[P_E] || p[P_W] == 3 * p[P_E]), VpError::ConfigInvariant);
    require!(p[P_DDEP] <= 86_400 && p[P_DEXIT] <= 86_400, VpError::ConfigInvariant);
    require!(p[P_LOUT] >= p[P_CNOTE] && p[P_LFEE] >= 64 * p[P_F], VpError::ConfigInvariant);
    require!(p[P_BOND] == 10_000_000 && p[P_LEASE] > 0 && p[P_LEASE] <= 150, VpError::ConfigInvariant);
    // D-V13 switch: 0 off, 1 on (founder 2026-10-04: claims built with the switch on)
    require!(p[P_CLAIMS] <= 1, VpError::ConfigInvariant);
    require!(p[P_CULIM] > 0 && p[P_CULIM] <= 1_400_000, VpError::ConfigInvariant);
    // D5 (2026-11-04): P_DELAY counts in unix seconds; at most 30 days
    require!(p[P_DELAY] <= P_DELAY_MAX, VpError::ConfigInvariant);
    require!(p[P_ASSET] < GL_P, VpError::ConfigInvariant);
    Ok(())
}

/// The treasury share bound (founder 2026-10-04 point 19): the share comes out of F after the 2 kappa of the
/// fee pot, so it never exceeds F - 2 kappa; F itself, V_min and V_exit (SD 7.6) are unchanged by it.
pub fn validate_treasury_share(p: &[u64; N_PARAMS], share: u64) -> Result<()> {
    require!(p[P_F] >= 2 * KAPPA && share <= p[P_F] - 2 * KAPPA, VpError::ConfigInvariant);
    Ok(())
}

/// The treasury fee of a deposit of `door` lamports at `bps` basis points, rounded up (never in the depositor's favour); the note is minted for door - fee. Written out, not u128::div_ceil (same value, no overflow): the deployed bytes, and the line numbers below, stay as they are.
#[allow(clippy::manual_div_ceil)]
pub fn deposit_fee(door: u64, bps: u64) -> u64 {
    ((door as u128 * bps as u128 + 9_999) / 10_000) as u64
}

/// The deposit fee bound (points 30 and 34): at most DEPOSIT_FEE_BPS_MAX, and every door still mints a note
/// strictly above F + V_min + the deposit cost (the no-loss floor of SD 7.6 G3 that doors_for applies to doors).
pub fn validate_deposit_fee(p: &[u64; N_PARAMS], bps: u64) -> Result<()> {
    require!(bps <= DEPOSIT_FEE_BPS_MAX, VpError::ConfigInvariant);
    let floor = p[P_F] + p[P_VMIN] + DEPOSIT_COST;
    let n = (p[P_NDOORS] as usize).min(10);
    for &d in &p[P_DOORS..P_DOORS + n] {
        require!(d - deposit_fee(d, bps) > floor, VpError::ConfigInvariant);
    }
    Ok(())
}

/// D79 (a): one refill of the relayer at unix time `now`. A period opens at the first refill that moves lamports once
/// the previous one is over (`now >= start + period`; a clock behind `start` keeps the period, which fails closed),
/// and the refills of one period add up to at most `target`. Returns what moves (the relayer's shortfall to its target,
/// within what the reserve holds above its rent and what the period has left) and the period state after it.
pub fn refill_step(target: u64, relayer: u64, available: u64, period: u64, start: u64, used: u64, now: u64) -> (u64, u64, u64) {
    let (start, used) = if now >= start.saturating_add(period) { (now, 0) } else { (start, used) };
    let amount = target.saturating_sub(relayer).min(available).min(target.saturating_sub(used));
    (amount, start, used + amount)
}

/// D79 (b): what a sweep moves to the treasury: everything above the floor, the reserve's rent plus one target.
pub fn sweep_amount(lamports: u64, rent: u64, target: u64) -> u64 {
    lamports.saturating_sub(rent.saturating_add(target))
}

/// The launch parameter block (C.5, five-minute parameters).
pub fn launch_params() -> [u64; N_PARAMS] {
    let mut p = [0u64; N_PARAMS];
    p[P_ASSET] = 0;
    p[P_F] = 650_000;
    p[P_CNOTE] = 10_000_000_000;
    p[P_VMIN] = 2_250_000;
    p[P_VEXIT] = 1_600_000;
    p[P_KAPPA] = KAPPA;
    p[P_BOND] = 10_000_000;
    p[P_LEASE] = 150;
    p[P_DDEP] = 0;
    p[P_DEXIT] = 0;
    p[P_K] = 0;
    p[P_E] = 750;
    p[P_W] = 2_250; // 3E (WP10c, founder point 51)
    p[P_LOUT] = 100_000_000_000;
    p[P_LFEE] = 20_000 * 650_000;
    p[P_TVL] = 1_000_000_000_000;
    p[P_DELAY] = 1_209_600; // 14 days in unix seconds (D5, 2026-11-04; was 3,024,000 slots, 7.5 days at 214.4 ms)
    p[P_CULIM] = 1_400_000;
    p[P_CUPRICE] = 0;
    p[P_MIGCAP] = 100_000_000_000;
    p[P_CLAIMS] = 0;
    let (d, n) = doors_for(p[P_F], p[P_VMIN]);
    p[P_NDOORS] = n as u64;
    p[P_DOORS..P_DOORS + 10].copy_from_slice(&d);
    p
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn brake_state_machine() {
        use BrakeStep::*;
        let b = BRAKE_SECS;
        let t = |x: u64| x as i64;
        // never engaged: inactive at every time; a call engages, from the first second of the clock on
        assert_eq!(brake_active(0, 0), Some(false));
        assert_eq!(brake_active(1, i64::MAX), Some(false));
        assert_eq!(brake_step(0, 0), Some((b << 1, Engage)));
        assert_eq!(brake_step(0, 100), Some(((100 + b) << 1, Engage)));
        // the deposit bit survives all three steps, and the brake never touches it
        assert_eq!(brake_step(1, 100), Some((((100 + b) << 1) | 1, Engage)));
        let w1 = brake_step(1, 100).unwrap().0;
        assert_eq!(w1 & DEPOSITS_PAUSED, 1);
        assert_eq!(brake_step(w1, 150), Some(((150 << 1) | 1, Release)));
        assert_eq!(brake_step((150 << 1) | 1, 151), Some(((150 << 1) | 1, Cooldown)));
        // engaged from the engage second up to end - 1: a call there releases, now
        let w = brake_step(0, 100).unwrap().0;
        assert_eq!(brake_end(w), 100 + b);
        assert_eq!(brake_active(w, 100), Some(true));
        assert_eq!(brake_active(w, t(100 + b - 1)), Some(true));
        assert_eq!(brake_active(w, t(100 + b)), Some(false));
        assert_eq!(brake_step(w, 100), Some((100 << 1, Release)));
        assert_eq!(brake_step(w, t(100 + b - 1)), Some(((100 + b - 1) << 1, Release)));
        // at its end it is over by itself; from there to end + b - 1 a call changes nothing (the cooldown), and at
        // end + b it engages again, exact to the second
        assert_eq!(brake_step(w, t(100 + b)), Some((w, Cooldown)));
        assert_eq!(brake_step(w, t(100 + 2 * b - 1)), Some((w, Cooldown)));
        assert_eq!(brake_step(w, t(100 + 2 * b)), Some(((100 + 3 * b) << 1, Engage)));
        // a release ends the brake now; the cooldown starts now
        let r = brake_step(w, 200).unwrap().0;
        assert_eq!(r, 200 << 1);
        assert_eq!(brake_active(r, 200), Some(false));
        assert_eq!(brake_step(r, 200), Some((r, Cooldown)));
        assert_eq!(brake_step(r, t(200 + b - 1)), Some((r, Cooldown)));
        assert_eq!(brake_step(r, t(200 + b)), Some(((200 + 2 * b) << 1, Engage)));
        // a release at the engage second itself: inactive, cooldown from there
        let r0 = brake_step(w, 100).unwrap().0;
        assert_eq!(brake_active(r0, 100), Some(false));
        assert_eq!(brake_step(r0, t(100 + b - 1)), Some((r0, Cooldown)));
        // the 1970 corner: a release at unix time 0 writes end 0, which reads as never engaged (a live cluster's
        // clock never reads 0)
        let w0 = brake_step(0, 0).unwrap().0;
        assert_eq!(brake_step(w0, 0), Some((0, Release)));
        assert_eq!(brake_step(0, 1), Some(((1 + b) << 1, Engage)));
        // a negative clock is refused whatever the state (BrakeState at the program, the link not consumed)
        assert_eq!(brake_now(-1), None);
        assert_eq!(brake_now(0), Some(0));
        for word in [0, 1, w, r, w | 1] {
            assert_eq!(brake_active(word, -1), None);
            assert_eq!(brake_active(word, i64::MIN), None);
            assert_eq!(brake_step(word, -1), None);
            assert_eq!(brake_step(word, i64::MIN), None);
        }
        // a 2026 clock (Clock::unix_timestamp of devnet row 8,715 read on 2026-11-03: 1,793,746,844)
        let now = 1_793_746_844i64;
        let w26 = brake_step(0, now).unwrap().0;
        assert_eq!(brake_end(w26), now as u64 + 172_800);
        assert_eq!(brake_active(w26, now + 172_799), Some(true));
        assert_eq!(brake_active(w26, now + 172_800), Some(false));
        assert_eq!(brake_step(w26, now + 172_800), Some((w26, Cooldown)));
        assert_eq!(brake_step(w26, now + 2 * 172_800).map(|x| x.1), Some(Engage));
        // no overflow near the top of the time range (i64::MAX = 2^63 - 1): an end past 2^63 - 1 is refused
        assert_eq!(brake_step(0, i64::MAX), None);
        assert_eq!(brake_step(0, t((1u64 << 63) - b)), None);
        assert_eq!(brake_step(0, t((1u64 << 63) - b - 1)), Some((((1u64 << 63) - 1) << 1, Engage)));
        let top = ((1u64 << 63) - 1) << 1;
        assert_eq!(brake_active(top, i64::MAX - 1), Some(true));
        assert_eq!(brake_active(top, i64::MAX), Some(false));
        assert_eq!(brake_step(top, i64::MAX - 1), Some(((((1u64 << 63) - 2) << 1), Release)));
        assert_eq!(brake_step(top, i64::MAX), Some((top, Cooldown)));
    }

    #[test]
    fn pause_commitment_binds_both_chains() {
        let sha = |b: &[u8]| solana_sha256_hasher::hashv(&[b]).to_bytes();
        let (p1, b1) = ([0x11u8; 32], [0x22u8; 32]);
        let (ph, bh) = (sha(&p1), sha(&b1));
        let c = pause_commit(&ph, &bh);
        // SHA-256 over the tag and the two heads, in that order, and nothing else
        let mut m = PAUSE_TAG.to_vec();
        m.extend_from_slice(&ph);
        m.extend_from_slice(&bh);
        assert_eq!(m.len(), 82);
        assert_eq!(c, sha(&m));
        assert_ne!(PAUSE_TAG.len() + 64, 32);
        // a known answer, computed outside this code (Python hashlib, 2026-11-04): pins the tag and the order
        let kat = pause_commit(&[0x11; 32], &[0x22; 32]);
        assert_eq!(kat.iter().map(|b| format!("{b:02x}")).collect::<String>(), "4986b93fa9ee94d7d452b13394ada01b128a3c75e52619385079fcf151382487");
        // the pause check opens with the pause link, the brake check with the brake link, never crossed
        assert_eq!(pause_commit(&sha(&p1), &bh), c);
        assert_eq!(pause_commit(&ph, &sha(&b1)), c);
        assert_ne!(pause_commit(&sha(&b1), &bh), c, "a brake link in the pause check");
        assert_ne!(pause_commit(&ph, &sha(&p1)), c, "a pause link in the brake check");
        assert_ne!(pause_commit(&bh, &ph), c, "the heads swapped");
        // the legacy check (a plain head) does not open a commitment with either link or either head
        for x in [p1, b1, ph, bh] {
            assert_ne!(sha(&x), c);
        }
    }

    #[test]
    fn p_delay_counts_in_seconds_and_is_bounded() {
        let mut p = launch_params();
        assert_eq!(p[P_DELAY], 1_209_600, "14 days in seconds");
        assert_eq!(P_DELAY_MAX, 30 * 86_400);
        p[P_DELAY] = P_DELAY_MAX;
        validate_params(&p, None).unwrap();
        p[P_DELAY] = P_DELAY_MAX + 1;
        assert!(validate_params(&p, None).is_err());
        p[P_DELAY] = u64::MAX;
        assert!(validate_params(&p, None).is_err());
        p[P_DELAY] = 0;
        validate_params(&p, None).unwrap();
        // 2026-01-01T00:00:00Z, above every slot number of 2026 (devnet 518,393,453 on 2026-11-04)
        assert_eq!(PEND_AT_MIN, 1_767_225_600);
        assert!(PEND_AT_MIN > 518_393_453 * 3);
    }

    #[test]
    fn launch_params_are_valid_and_doors_match() {
        let p = launch_params();
        validate_params(&p, None).unwrap();
        assert_eq!(p[P_NDOORS], 10);
        assert_eq!(p[P_DOORS], 5_000_000);
        assert_eq!(p[P_DOORS + 9], 5_000_000_000);
        assert_eq!(v_exit_for(650_000), 1_600_000);
        assert_eq!(v_exit_for(600_000), 1_500_000);
    }

    #[test]
    fn envelope_profiles_require_the_complete_table_and_zero_padding() {
        for (count, doors) in [(6, LEGACY_ENVELOPE_DOORS), (9, ENVELOPE_DOORS_9)] {
            let mut p = launch_params();
            p[P_CNOTE] = 100_000_000_000 + p[P_F];
            p[P_LOUT] = p[P_CNOTE];
            p[P_CLAIMS] = 1;
            p[P_NDOORS] = count;
            p[P_DOORS..].copy_from_slice(&doors);
            validate_params(&p, None).unwrap();

            let mut wrong_count = p;
            wrong_count[P_NDOORS] -= 1;
            assert!(validate_params(&wrong_count, None).is_err());
            let mut extra = p;
            extra[P_DOORS + count as usize] = 1;
            assert!(validate_params(&extra, None).is_err());
            p.swap(P_DOORS, P_DOORS + 1);
            assert!(validate_params(&p, None).is_err());
        }
    }

    /// D75: a door + 3F era has the note cap 100 SOL + 3F and the nine doors; the six-door profile keeps 100 SOL + F;
    /// no other cap is an envelope pool. The credit beyond the face follows the cap.
    #[test]
    fn envelope_cap_is_door_plus_f_or_door_plus_3f_with_nine_doors() {
        let f = 650_000u64;
        assert_eq!(ENVELOPE_FACE_CAP, 100_000_000_000);
        for (count, doors) in [(6, LEGACY_ENVELOPE_DOORS), (9, ENVELOPE_DOORS_9)] {
            let mut p = launch_params();
            p[P_CLAIMS] = 1;
            p[P_NDOORS] = count;
            p[P_DOORS..].copy_from_slice(&doors);
            for (k, ok) in [(0u64, false), (1, true), (2, false), (3, count == 9), (4, false)] {
                p[P_CNOTE] = ENVELOPE_FACE_CAP + k * f;
                p[P_LOUT] = p[P_CNOTE];
                assert_eq!(validate_params(&p, None).is_ok(), ok, "{count} doors, cap 100 SOL + {k}F");
                assert_eq!(envelope_prepaid(&p), Some(k * f));
            }
            for cap in [ENVELOPE_FACE_CAP + 3 * f - 1, ENVELOPE_FACE_CAP + 3 * f + 1, ENVELOPE_FACE_CAP + f + 1] {
                p[P_CNOTE] = cap;
                p[P_LOUT] = cap;
                assert!(validate_params(&p, None).is_err(), "{count} doors, cap {cap}");
            }
            // the exit limit must cover the larger cap too
            p[P_CNOTE] = ENVELOPE_FACE_CAP + 3 * f;
            p[P_LOUT] = ENVELOPE_FACE_CAP + f;
            assert!(validate_params(&p, None).is_err());
        }
        // not an envelope pool: no credit beyond the door
        assert_eq!(envelope_prepaid(&launch_params()), None);
    }
    /// WP10c (founder point 51): a window of three checkpoints at launch; two stays valid; nothing else is
    #[test]
    fn window_of_three_checkpoints() {
        let mut p = launch_params();
        assert_eq!(p[P_W], 3 * p[P_E]);
        validate_params(&p, None).unwrap();
        p[P_W] = 2 * p[P_E];
        validate_params(&p, None).unwrap();
        for w in [p[P_E], 4 * p[P_E], 3 * p[P_E] + 1, 0] {
            p[P_W] = w;
            assert!(validate_params(&p, None).is_err(), "W = {w} accepted");
        }
    }
    #[test]
    fn deposit_fee_rounds_up_and_is_bounded() {
        assert_eq!(deposit_fee(1_000_000_000, 100), 10_000_000);
        assert_eq!(deposit_fee(5_000_000, 100), 50_000);
        assert_eq!(deposit_fee(1, 1), 1);
        assert_eq!(deposit_fee(10_001, 1), 2);
        assert_eq!(deposit_fee(10_000, 1), 1);
        assert_eq!(deposit_fee(5_000_000_000, 0), 0);
        let p = launch_params();
        validate_deposit_fee(&p, 100).unwrap();
        validate_deposit_fee(&p, DEPOSIT_FEE_BPS_MAX).unwrap();
        assert!(validate_deposit_fee(&p, DEPOSIT_FEE_BPS_MAX + 1).is_err());
    }
    /// D79 (a): the drain loop of a leaked relayer key (spend everything, refill, again) takes one target per period.
    #[test]
    fn refill_cap_per_period() {
        let (t, d) = (2_500_000_000u64, REFILL_PERIOD_DEFAULT);
        let now = 1_796_300_000u64; // 2026-12-03 in unix seconds
        // the first refill opens a period at now, up to the shortfall
        assert_eq!(refill_step(t, 2_000_000_000, u64::MAX, d, 0, 0, now), (500_000_000, now, 500_000_000));
        // the loop: the relayer empties itself and asks again; the period's budget runs out at one target
        let (mut start, mut used, mut taken) = (0, 0, 0u64);
        for i in 0..10 {
            let (a, s, u) = refill_step(t, 0, u64::MAX, d, start, used, now + i);
            (start, used) = (s, u);
            taken += a;
        }
        assert_eq!((taken, start, used), (t, now, t));
        // one second before the period's end: nothing; at its end: a new period, one target again
        assert_eq!(refill_step(t, 0, u64::MAX, d, start, used, now + d - 1), (0, now, t));
        assert_eq!(refill_step(t, 0, u64::MAX, d, start, used, now + d), (t, now + d, t));
        // partial refills add up within the period
        assert_eq!(refill_step(t, t - 300, u64::MAX, d, now, t - 1_000, now + 5), (300, now, t - 700));
        assert_eq!(refill_step(t, 0, u64::MAX, d, now, t - 700, now + 6), (700, now, t));
        // never more than the reserve holds above its rent, nor above the target, nor anything at the target
        assert_eq!(refill_step(t, 0, 123, d, 0, 0, now), (123, now, 123));
        assert_eq!(refill_step(t, t, u64::MAX, d, 0, 0, now), (0, now, 0));
        assert_eq!(refill_step(t, t + 1, u64::MAX, d, 0, 0, now), (0, now, 0));
        // a clock behind the period's start keeps the period (fails closed)
        assert_eq!(refill_step(t, 0, u64::MAX, d, now, t, now - 10), (0, now, t));
        // no overflow at the top of the range
        assert_eq!(refill_step(t, 0, u64::MAX, REFILL_PERIOD_MAX, u64::MAX - 5, t, u64::MAX - 1), (0, u64::MAX - 5, t));
        assert_eq!(refill_step(u64::MAX, 0, u64::MAX, d, 0, 0, u64::MAX), (u64::MAX, u64::MAX, u64::MAX));
        assert!(REFILL_PERIOD_MIN <= REFILL_PERIOD_DEFAULT && REFILL_PERIOD_DEFAULT <= REFILL_PERIOD_MAX);
        assert_eq!((REFILL_PERIOD_MIN, REFILL_PERIOD_MAX), (3_600, 2_592_000));
        assert_eq!((FEE_RESERVE_SIZE_V1, FEE_RESERVE_SIZE, FR_USED + 8), (56, 80, 80));
    }
    /// D79 (b): the sweep leaves the rent and one target, and moves the rest.
    #[test]
    fn sweep_leaves_rent_and_one_target() {
        let (rent, t) = (1_447_680u64, 2_500_000_000u64);
        assert_eq!(sweep_amount(rent + t + 30_000_000, rent, t), 30_000_000);
        assert_eq!(sweep_amount(rent + t, rent, t), 0);
        assert_eq!(sweep_amount(rent + t - 1, rent, t), 0);
        assert_eq!(sweep_amount(rent, rent, t), 0);
        assert_eq!(sweep_amount(u64::MAX, rent, u64::MAX), 0);
    }
}
