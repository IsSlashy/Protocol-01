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
    #[msg("value pool: brake refused (engage during its cooldown, release while not engaged, or a negative clock)")]
    BrakeState, // 9150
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

// ---- seeds ----
pub const S_CFG: &[u8] = b"p01v2-config";
pub const S_VLT: &[u8] = b"p01v2-vault";
pub const S_POT: &[u8] = b"p01v2-pot";
pub const S_ACC: &[u8] = b"p01v2-acc";
pub const S_TRE: &[u8] = b"p01v2-tree";
pub const S_STG: &[u8] = b"p01v2-stage";
pub const S_CONSUMER: &[u8] = b"p01v2-consumer";

/// p01_stark_verifier_v2 (wp6-interface).
pub const VERIFIER_V2: Pubkey = pubkey!("DpqfTShwGBKQVe21EDHpg6rxkWsMYVVmbMUuK33nnAJN");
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
pub const C_AUTH: usize = 16;
pub const C_P: usize = 48;
pub const C_PEND: usize = 304;
pub const C_PEND_SLOT: usize = 560;
pub const C_PAUSE_HEAD: usize = 568;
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
/// upgrade path allows; it ends on its own at its end time, and a new engagement is refused until BRAKE_SECS
/// after the previous end, so a leaked pause chain can stop spends at most half of the time.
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

/// The new C_PAUSED word after `vp_brake` at `unix_timestamp`, or None when the call must be refused.
/// engage: refused while engaged and during the cooldown of BRAKE_SECS after the previous end;
/// release: refused unless engaged, and ends the brake now (the cooldown then starts now).
/// Both refuse a negative timestamp.
pub fn brake_next(paused_word: u64, unix_timestamp: i64, engage: bool) -> Option<u64> {
    let now = brake_now(unix_timestamp)?;
    let end = brake_end(paused_word);
    let dep = paused_word & DEPOSITS_PAUSED;
    if engage {
        let free = end == 0 || now >= end.checked_add(BRAKE_SECS)?;
        if !free {
            return None;
        }
        let new_end = now.checked_add(BRAKE_SECS)?;
        if new_end >= 1u64 << 63 {
            return None;
        }
        Some((new_end << 1) | dep)
    } else {
        if !brake_active(paused_word, unix_timestamp)? {
            return None;
        }
        Some((now << 1) | dep)
    }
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
pub const BUF_SIZE: usize = 176_416;
pub const BUF_REC0: usize = 173_728;
pub const BUF_REC1: usize = 175_072;
pub const REC_LEN: usize = 1_344;
/// Receipts the verifier's finalize and expire_lease take: 8 fragments + 3
/// phase-2 parts (p01_stark_verifier_v2 NUM_RECEIPTS).
pub const N_RCPT: usize = 11;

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
    let (doors, n) = doors_for(p[P_F], p[P_VMIN]);
    require!(p[P_NDOORS] as usize == n && n > 0, VpError::ConfigInvariant);
    for i in 0..10 {
        let want = if i < n { doors[i] } else { 0 };
        require!(p[P_DOORS + i] == want, VpError::ConfigInvariant);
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
    p[P_DELAY] = 3_024_000; // 14 days at 400 ms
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
        let b = BRAKE_SECS;
        let t = |x: u64| x as i64;
        // never engaged: inactive at every time, engage works, release refused
        assert_eq!(brake_active(0, 0), Some(false));
        assert_eq!(brake_active(1, i64::MAX), Some(false));
        assert_eq!(brake_next(0, 100, false), None);
        assert_eq!(brake_next(0, 100, true), Some((100 + b) << 1));
        // the deposit bit survives both directions, and the brake never touches it
        assert_eq!(brake_next(1, 100, true), Some(((100 + b) << 1) | 1));
        let w = brake_next(1, 100, true).unwrap();
        assert_eq!(w & DEPOSITS_PAUSED, 1);
        assert_eq!(brake_next(w, 150, false), Some((150 << 1) | 1));
        // engaged: active from the engage second up to end - 1, inactive at end
        let w = brake_next(0, 100, true).unwrap();
        assert_eq!(brake_end(w), 100 + b);
        assert_eq!(brake_active(w, 100), Some(true));
        assert_eq!(brake_active(w, t(100 + b - 1)), Some(true));
        assert_eq!(brake_active(w, t(100 + b)), Some(false));
        // engage while engaged or in the cooldown: refused up to the end of the cooldown, exact to the second
        assert_eq!(brake_next(w, 100, true), None);
        assert_eq!(brake_next(w, t(100 + b), true), None);
        assert_eq!(brake_next(w, t(100 + 2 * b - 1), true), None);
        assert_eq!(brake_next(w, t(100 + 2 * b), true), Some((100 + 3 * b) << 1));
        // release: only while engaged; it ends the brake now and the cooldown starts now
        assert_eq!(brake_next(w, t(100 + b), false), None);
        let r = brake_next(w, 200, false).unwrap();
        assert_eq!(r, 200 << 1);
        assert_eq!(brake_active(r, 200), Some(false));
        assert_eq!(brake_next(r, t(200 + b - 1), true), None);
        assert_eq!(brake_next(r, t(200 + b), true), Some((200 + 2 * b) << 1));
        // a release at the engage second itself leaves end = now: inactive, cooldown from there
        let r0 = brake_next(w, 100, false).unwrap();
        assert_eq!(brake_active(r0, 100), Some(false));
        assert_eq!(brake_next(r0, t(100 + b - 1), true), None);
        // a negative clock is refused by every decision, whatever the state (BrakeState at the program)
        assert_eq!(brake_now(-1), None);
        assert_eq!(brake_now(0), Some(0));
        for word in [0, 1, w, r, w | 1] {
            assert_eq!(brake_active(word, -1), None);
            assert_eq!(brake_active(word, i64::MIN), None);
            assert_eq!(brake_next(word, -1, true), None);
            assert_eq!(brake_next(word, -1, false), None);
        }
        // a 2026 clock (Clock::unix_timestamp of devnet row 8,715 read on 2026-11-03: 1,793,746,844)
        let now = 1_793_746_844i64;
        let w26 = brake_next(0, now, true).unwrap();
        assert_eq!(brake_end(w26), now as u64 + 172_800);
        assert_eq!(brake_active(w26, now + 172_799), Some(true));
        assert_eq!(brake_active(w26, now + 172_800), Some(false));
        // no overflow near the top of the time range (i64::MAX = 2^63 - 1)
        assert_eq!(brake_next(0, i64::MAX, true), None);
        assert_eq!(brake_next(0, t((1u64 << 63) - b), true), None);
        assert_eq!(brake_next(0, t((1u64 << 63) - b - 1), true), Some(((1u64 << 63) - 1) << 1));
        let top = ((1u64 << 63) - 1) << 1;
        assert_eq!(brake_next(top, i64::MAX, true), None);
        assert_eq!(brake_active(top, i64::MAX - 1), Some(true));
        assert_eq!(brake_active(top, i64::MAX), Some(false));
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
}
