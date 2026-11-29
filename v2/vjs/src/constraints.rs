//! The constraints of the VJS AIR, for any [`Fe`]: the one source both halves
//! of the AIR evaluate (the verifier at z, `AirV2::quotient_at_z`; the prover on
//! the LDE domain, `AirProver::composition_on_lde`; `air.rs`).
//!
//! The composition polynomial is
//!
//!   q(X) = (1 / Z_T(X)) · sum_t alpha_t C_t(X)  +  sum_e (1 / (X - g^(r_e))) · sum_ch alpha_ch F_(e,ch)(X)
//!
//! - Z_T vanishes on the witness transitions i -> i + 1, i = 0 .. WITNESS_ROWS - 2,
//!   so no transition constraint reads a mask row (A4b);
//! - the C_t are the transition constraints: the Poseidon2 rounds, the carries
//!   (each multiplied by the product of (X - g^r) over its reset links, so it
//!   is not enforced there), the range digits, and the Merkle levels selected
//!   by the path flag;
//! - the F_(e,ch) are the events of event row r_e (row 0 or a link row of
//!   `layout::EVENT_SLOTS`): at most one per channel ch per row, so a channel's
//!   rational terms have their poles at distinct rows and the sum is a
//!   polynomial exactly when every event vanishes at its row.
//!
//! Degrees (n = 4,096; a committed column has degree 4,095, a period-32 column
//! at most 3,968, `tests/theorem_h.rs`): the full and partial rounds are
//! 3,968 + 7 × 4,095 = 32,633, over Z_T of degree 3,843: q has degree at most
//! 28,790, below the bound (k - 1)m + n = 31,907 of profile V61 (k = 8). No
//! constraint multiplies two selectors with the S-box.

use crate::fe::{is_ok0, is_ok2, is_oknz, is_path, Fe};
use crate::layout::*;
use crate::native::pi;
use crate::p2::{self, dom, len, row_kind, round_constant, RowKind, IV_MERKLE};
use crate::template::{self as tpl, QInputs, Quantity};
use p01_compact_v2::Ext;
use p01_poseidon2::hash::DOMAIN_TAG;

// ---- constraint ids (the composition coefficient each one takes) -----------------
pub const C_ROUND: usize = 0; // 12
pub const C_CARRY: usize = 12; // 38, in column order of CARRY_GROUPS
pub const C_RANGE_ACC: usize = 50;
pub const C_BIT0: usize = 51;
pub const C_BIT1: usize = 52;
pub const C_PATH_STATE: usize = 53; // 12
pub const C_PATH_LOAD: usize = 65; // 8
pub const C_PATH_DIR: usize = 73;
pub const C_EVENT: usize = 74; // one per channel
/// Event channels: state lanes 0..12, load positions 12..20, the 4-wide group
/// 20..24, the range compare 24, and six single checks 25..31.
pub const CH_STATE: usize = 0;
pub const CH_LOAD: usize = 12;
pub const CH_GROUP: usize = 20;
pub const CH_RANGE: usize = 24;
pub const CH_MISC: usize = 25;
pub const CHANNELS: usize = 31;
/// Constraints combined: the shape's C for the calculator.
pub const NUM_CONSTRAINTS: usize = C_EVENT + CHANNELS;

const _: () = assert!(NUM_CONSTRAINTS == 105);

// ---- the period-32 public columns ----------------------------------------------------
/// The values of the period-32 columns at one point.
#[derive(Clone, Copy, Debug)]
pub struct Periodic<F> {
    /// Round constant of each lane.
    pub rc: [F; 12],
    pub load: F,
    pub full: F,
    pub part: F,
    pub link: F,
    /// Rows 0..19: acc' = 4 acc + digit'.
    pub acc: F,
    /// Rows 19..31: acc' = acc.
    pub hold: F,
    /// Rows 0..20: the digit bits are boolean.
    pub dig: F,
}

/// The value of each period-32 column at row r of a slot (the prover's table
/// and the verifier's interpolation both start from this).
pub fn periodic_at_row(r: usize) -> Periodic<u64> {
    let kind = row_kind(r);
    Periodic {
        rc: core::array::from_fn(|k| round_constant(r, k)),
        load: (kind == RowKind::Load) as u64,
        full: (kind == RowKind::Full) as u64,
        part: (kind == RowKind::Partial) as u64,
        link: (kind == RowKind::Link) as u64,
        acc: (r < DIGIT_ROWS - 1) as u64,
        hold: (DIGIT_ROWS - 1..SLOT_ROWS - 1).contains(&r) as u64,
        dig: (r < DIGIT_ROWS) as u64,
    }
}

/// The periodic columns from the 32 row indicators I_r (I_r = 1 on the rows
/// of a slot at offset r, 0 elsewhere).
#[cfg_attr(target_os = "solana", inline(never))]
pub fn periodic_from_indicators<F: Fe>(ind: &[F; SLOT_ROWS]) -> Periodic<F> {
    let mut p = Periodic {
        rc: [F::zero(); 12],
        load: F::zero(),
        full: F::zero(),
        part: F::zero(),
        link: F::zero(),
        acc: F::zero(),
        hold: F::zero(),
        dig: F::zero(),
    };
    for (r, &i) in ind.iter().enumerate() {
        let v = periodic_at_row(r);
        for k in 0..12 {
            if v.rc[k] != 0 {
                p.rc[k] = p.rc[k] + F::cst(v.rc[k]) * i;
            }
        }
        let add = |acc: &mut F, on: u64| {
            if on == 1 {
                *acc = *acc + i;
            }
        };
        add(&mut p.load, v.load);
        add(&mut p.full, v.full);
        add(&mut p.part, v.part);
        add(&mut p.link, v.link);
        add(&mut p.acc, v.acc);
        add(&mut p.hold, v.hold);
        add(&mut p.dig, v.dig);
    }
    p
}

/// Everything public a point needs besides the trace values.
#[derive(Clone, Copy, Debug)]
pub struct Ctx<F> {
    pub per: Periodic<F>,
    /// 1 / Z_T.
    pub zt_inv: F,
    /// 1 / (x - g^(r_e)) for each event row.
    pub ev_inv: [F; NUM_EVENT_ROWS],
    /// Product of (x - g^r) over the reset links of each carry group.
    pub reset: [F; CARRY_GROUPS.len()],
}

impl<F: Fe> Ctx<F> {
    /// Every entry zero (`air::ctx_into` fills it).
    pub fn zero() -> Self {
        let z = F::zero();
        Ctx {
            per: Periodic { rc: [z; 12], load: z, full: z, part: z, link: z, acc: z, hold: z, dig: z },
            zt_inv: z,
            ev_inv: [z; NUM_EVENT_ROWS],
            reset: [z; CARRY_GROUPS.len()],
        }
    }
}

// ---- events ---------------------------------------------------------------------------
/// What a range compare checks.
pub type Q = Quantity;

/// One event: a polynomial expression in the frame (cur = the event row,
/// nxt = the row after it) and the public inputs, that must vanish at its row.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Form {
    /// nxt state lane = 0 (a fresh rate lane).
    StateZero(u8),
    /// nxt state lane = constant.
    StateConst(u8, u64),
    /// nxt state lane = cur state lane (the sponge continues).
    StateCont(u8),
    /// nxt lane 9 = 260 + 5 [okind = 2] (T2: domain 260 or 265).
    StateT2Domain,
    /// nxt lane 9 = 263 + [okind != 0] (the nullifier: domain 263 or 264).
    StateNfDomain,
    /// cur state lane = constant (row 0).
    Row0State(u8, u64),
    /// cur load position = constant (row 0).
    Row0Load(u8, u64),
    /// cur BAL = 0 (row 0).
    Row0Balance,
    /// nxt load position = constant.
    LoadConst(u8, u64),
    /// nxt load position = a column, of the next row or of this one.
    LoadCol { pos: u8, col: u8, next: bool },
    /// nxt load position = a public input.
    LoadPub(u8, u8),
    /// nxt load position = a lane of this row's state (an adjacent output).
    LoadState(u8, u8),
    /// nxt load 2 = kind + 2 okind (an input's tag).
    LoadTag,
    /// nxt load 2 = 2 okind' (an output's tag: kind 0).
    LoadTagOut,
    /// T2a, positions 0..4: claim pk = PK, take-back pk = T1 (cur state).
    LoadClaimOrTakeBack(u8),
    /// T2a, position 4: claim pk_4 = PK_4.
    LoadClaim4,
    /// T2a, positions 5..8: refund or draw o_ref_(0..3) = T1 (cur state).
    LoadRefundOrDraw(u8),
    /// T2b, position 0: refund or draw o_ref_3 = T1_3 (AUX).
    LoadRefundOrDraw3,
    /// Xa, positions 0..4: o = T1 (AUX) for okind 0, T2 (cur state) otherwise.
    LoadOwner(u8),
    /// nfa, positions 0..4: nk (okind 0) or the leaf (cur state).
    LoadNfHead(u8),
    /// nfa and nfb: [okind = 0] beta_k.
    LoadNfBeta { pos: u8, beta: u8 },
    /// P0: (1 - dir)(load_k - AUX_k), dir = IDX - 2 IDX'.
    LoadPathLeft(u8),
    /// P0: dir (load_(4+k) - AUX_k).
    LoadPathRight(u8),
    /// nxt carried column = cur state lane (AUX, NK loaded from an output).
    GroupLoad { col: u8, lane: u8 },
    /// cur state lane = public input (nf_i, cm_j).
    DigestPub { lane: u8, idx: u8 },
    /// (v + okind)(cur state lane - root_k) (C6).
    Membership(u8),
    /// cur RACC = the quantity (the slot's 40-bit range check).
    Range(Q),
    /// kind (or z') boolean.
    KindBool,
    RbBool,
    OkindDomain,
    RbWithOkind,
    KindWithOkind,
    /// z' v' = 0.
    ZeroFlagOnZero,
    /// BAL' = BAL + v.
    BalAdd,
    /// BAL' = BAL - v'.
    BalSub,
    /// BAL' = BAL - delta (IDX during the outputs).
    BalSubDelta,
    /// BAL = v_out + fee.
    BalFinal,
    /// A dummy (v + okind = 0) has idx 0: IDX (1 - (v + okind) L_0), L_0 a free cell.
    DummyIndex,
    /// IDX = 0 after the 22 halvings.
    IdxZero,
    /// KIND' = 2: the path flag.
    KindPath,
    /// dir (dir - 1) = 0, dir = IDX - 2 IDX'.
    DirBool,
}

/// Visit the events of event row `e` as (channel, form).
pub fn events<V: FnMut(usize, Form)>(e: usize, mut v: V) {
    if e == 0 {
        return row0_events(&mut v);
    }
    link_events(EVENT_SLOTS[e - 1], &mut v)
}

fn row0_events<V: FnMut(usize, Form)>(v: &mut V) {
    let iv = p2::sponge_iv(dom::NK, len::NK);
    for k in 0..8u8 {
        v(CH_STATE + k as usize, Form::Row0State(k, 0));
    }
    for k in 0..4u8 {
        v(CH_STATE + 8 + k as usize, Form::Row0State(8 + k, iv[k as usize]));
    }
    // NK block: sk (4 free felts), the pad felt, zeros.
    v(CH_LOAD + 4, Form::Row0Load(4, 1));
    for k in 5..8u8 {
        v(CH_LOAD + k as usize, Form::Row0Load(k, 0));
    }
    v(CH_MISC, Form::Row0Balance);
}

fn fresh<V: FnMut(usize, Form)>(v: &mut V, domain: u64, length: u64) {
    for k in 0..8u8 {
        v(CH_STATE + k as usize, Form::StateZero(k));
    }
    let iv = p2::sponge_iv(domain, length);
    for k in 0..4u8 {
        v(CH_STATE + 8 + k as usize, Form::StateConst(8 + k, iv[k as usize]));
    }
}

fn fresh_domain<V: FnMut(usize, Form)>(v: &mut V, domain: Form, length: u64) {
    for k in 0..8u8 {
        v(CH_STATE + k as usize, Form::StateZero(k));
    }
    v(CH_STATE + 8, Form::StateConst(8, DOMAIN_TAG));
    v(CH_STATE + 9, domain);
    v(CH_STATE + 10, Form::StateConst(10, length));
    v(CH_STATE + 11, Form::StateConst(11, 1));
}

fn merkle<V: FnMut(usize, Form)>(v: &mut V) {
    for k in 0..8u8 {
        v(CH_STATE + k as usize, Form::StateZero(k));
    }
    for k in 0..4u8 {
        v(CH_STATE + 8 + k as usize, Form::StateConst(8 + k, IV_MERKLE[k as usize]));
    }
}

fn cont<V: FnMut(usize, Form)>(v: &mut V) {
    for k in 0..12u8 {
        v(CH_STATE + k as usize, Form::StateCont(k));
    }
}

fn load<V: FnMut(usize, Form)>(v: &mut V, pos: u8, f: Form) {
    v(CH_LOAD + pos as usize, f);
}

fn load_col<V: FnMut(usize, Form)>(v: &mut V, pos: u8, col: usize, next: bool) {
    load(v, pos, Form::LoadCol { pos, col: col as u8, next });
}

fn load_pad<V: FnMut(usize, Form)>(v: &mut V, one_at: u8) {
    load(v, one_at, Form::LoadConst(one_at, 1));
    for k in one_at + 1..8 {
        load(v, k, Form::LoadConst(k, 0));
    }
}

fn group_load<V: FnMut(usize, Form)>(v: &mut V, col0: usize) {
    for k in 0..4u8 {
        v(CH_GROUP + k as usize, Form::GroupLoad { col: (col0 + k as usize) as u8, lane: k });
    }
}

/// Into T1a of an input: a fresh OWNER sponge, block [nk, d, beta_0..3].
fn into_t1a<V: FnMut(usize, Form)>(v: &mut V) {
    fresh(v, dom::OWNER, len::OWNER);
    for k in 0..4u8 {
        load_col(v, k, NK + k as usize, true);
    }
    for k in 0..3u8 {
        load_col(v, 5 + k, BETA + k as usize, true);
    }
}

/// Into X'a of an output: a fresh NOTEX sponge, block [o', psi'_0..4], all free.
fn into_out_xa<V: FnMut(usize, Form)>(v: &mut V) {
    fresh(v, dom::NOTEX, len::NOTEX);
}

fn link_events<V: FnMut(usize, Form)>(s: usize, v: &mut V) {
    use sub::*;
    let misc = |v: &mut V, n: usize, f: Form| v(CH_MISC + n, f);
    match slot(s) {
        Slot::Nk => {
            // nk into its carried group; input 0 starts.
            group_load(v, NK);
            into_t1a(v);
        }
        Slot::In(i, k) => match k {
            T1A => {
                cont(v);
                for p in 0..8u8 {
                    load_col(v, p, BETA + 3 + p as usize, false);
                }
                v(CH_RANGE, Form::Range(Q::InputValue));
                misc(v, 0, Form::KindBool);
                misc(v, 1, Form::RbBool);
                misc(v, 2, Form::OkindDomain);
                misc(v, 3, Form::RbWithOkind);
                misc(v, 4, Form::KindWithOkind);
                misc(v, 5, Form::BalAdd);
            }
            T1B => {
                cont(v);
                load_col(v, 0, BETA + 11, false);
                load_pad(v, 1);
                v(CH_RANGE, Form::Range(Q::Maturity));
                misc(v, 0, Form::DummyIndex);
            }
            T1C => {
                // T2: CLAIMOWNER (260) or ENVOWNER (265) by okind.
                fresh_domain(v, Form::StateT2Domain, len::T2);
                for p in 0..4u8 {
                    load(v, p, Form::LoadClaimOrTakeBack(p));
                }
                load(v, 4, Form::LoadClaim4);
                for p in 5..8u8 {
                    load(v, p, Form::LoadRefundOrDraw(p));
                }
                group_load(v, AUX); // T1
                v(CH_RANGE, Form::Range(Q::DepositMaturity));
            }
            T2A => {
                cont(v);
                load(v, 0, Form::LoadRefundOrDraw3);
                load_pad(v, 2);
                v(CH_RANGE, Form::Range(Q::Time));
            }
            T2B => {
                fresh(v, dom::NOTEX, len::NOTEX);
                for p in 0..4u8 {
                    load(v, p, Form::LoadOwner(p));
                }
                for p in 0..4u8 {
                    load_col(v, 4 + p, PSI + p as usize, false);
                }
            }
            XA => {
                cont(v);
                for p in 0..4u8 {
                    load_col(v, p, PSI + 4 + p as usize, false);
                }
            }
            XB => {
                cont(v);
                load_pad(v, 4);
            }
            XC => {
                fresh(v, dom::LEAF, len::LEAF);
                load_col(v, 0, VALUE, false);
                load(v, 1, Form::LoadPub(1, pi::A as u8));
                load(v, 2, Form::LoadTag);
                for p in 0..4u8 {
                    load_col(v, 3 + p, RHO + p as usize, false);
                }
                load(v, 7, Form::LoadState(7, 0));
                group_load(v, AUX); // X
            }
            LA => {
                cont(v);
                for p in 0..3u8 {
                    load_col(v, p, AUX + 1 + p as usize, false);
                }
            }
            LB => {
                cont(v);
                load_pad(v, 3);
            }
            LC => {
                fresh_domain(v, Form::StateNfDomain, len::NF);
                for p in 0..4u8 {
                    load(v, p, Form::LoadNfHead(p));
                }
                for p in 0..4u8 {
                    load(v, 4 + p, Form::LoadNfBeta { pos: 4 + p, beta: p });
                }
                group_load(v, AUX); // the leaf
            }
            NFA => {
                cont(v);
                for p in 0..8u8 {
                    load(v, p, Form::LoadNfBeta { pos: p, beta: 4 + p });
                }
            }
            NFB => {
                cont(v);
                for p in 0..4u8 {
                    load_col(v, p, RHO + p as usize, false);
                }
                for p in 0..4u8 {
                    load_col(v, 4 + p, PSI + p as usize, false);
                }
            }
            NFC => {
                cont(v);
                for p in 0..4u8 {
                    load_col(v, p, PSI + 4 + p as usize, false);
                }
                load_col(v, 4, IDX, false);
                load(v, 5, Form::LoadPub(5, pi::G as u8));
                load(v, 6, Form::LoadPub(6, pi::ERA as u8));
                load(v, 7, Form::LoadConst(7, 1));
            }
            NFD => {
                merkle(v);
                for l in 0..4u8 {
                    v(CH_GROUP + l as usize, Form::DigestPub { lane: l, idx: pi::nf(i as usize) as u8 });
                }
                for p in 0..4u8 {
                    load(v, p, Form::LoadPathLeft(p));
                    load(v, 4 + p, Form::LoadPathRight(p));
                }
                misc(v, 0, Form::KindPath);
                misc(v, 1, Form::DirBool);
            }
            P21 => {
                for l in 0..4u8 {
                    v(CH_GROUP + l as usize, Form::Membership(l));
                }
                misc(v, 0, Form::IdxZero);
                if i == 0 {
                    into_t1a(v);
                } else {
                    into_out_xa(v);
                }
            }
            _ => unreachable!("the links between two Merkle levels are the path flag's"),
        },
        Slot::Out(j, k) => match k {
            OXA => {
                cont(v);
                for p in 0..4u8 {
                    load_col(v, 4 + p, PSI + p as usize, false);
                }
                v(CH_RANGE, Form::Range(Q::OutputValue));
                misc(v, 0, Form::KindBool);
                misc(v, 1, Form::OkindDomain);
                misc(v, 2, Form::ZeroFlagOnZero);
                misc(v, 3, Form::BalSub);
            }
            OXB => {
                cont(v);
                for p in 0..4u8 {
                    load_col(v, p, PSI + 4 + p as usize, false);
                }
                load_pad(v, 4);
                v(CH_RANGE, Form::Range(Q::Cap));
            }
            OXC => {
                fresh(v, dom::LEAF, len::LEAF);
                load_col(v, 0, VALUE, false);
                load(v, 1, Form::LoadPub(1, pi::A as u8));
                load(v, 2, Form::LoadTagOut);
                for p in 0..4u8 {
                    load(v, 3 + p, Form::LoadPub(3 + p, (pi::nf(j as usize) + p as usize) as u8));
                }
                load(v, 7, Form::LoadState(7, 0));
                group_load(v, AUX); // X'
                v(CH_RANGE, Form::Range(Q::OutputMinimum));
            }
            OLA => {
                cont(v);
                for p in 0..3u8 {
                    load_col(v, p, AUX + 1 + p as usize, false);
                }
                for p in 0..5u8 {
                    load_col(v, 3 + p, PSI + p as usize, false);
                }
                if j == 1 {
                    v(CH_RANGE, Form::Range(Q::Delta));
                }
            }
            OLB => {
                cont(v);
                for p in 0..3u8 {
                    load_col(v, p, PSI + 5 + p as usize, false);
                }
                load_pad(v, 3);
                if j == 1 {
                    v(CH_RANGE, Form::Range(Q::Abandon));
                    misc(v, 0, Form::BalSubDelta);
                }
            }
            OLC => {
                for l in 0..4u8 {
                    v(CH_GROUP + l as usize, Form::DigestPub { lane: l, idx: pi::cm(j as usize) as u8 });
                }
                if j == 0 {
                    into_out_xa(v);
                } else {
                    misc(v, 0, Form::BalFinal);
                }
            }
            _ => unreachable!(),
        },
        Slot::Idle => {
            // C12: the public inputs no other constraint reads unconditionally.
            let pins: [usize; 8] = if s == PIN_SLOTS[0] {
                [pi::ROOT, pi::ROOT + 1, pi::ROOT + 2, pi::ROOT + 3, pi::B_DEP, pi::T_LO, pi::T_HI, pi::PK]
            } else {
                [pi::PK + 1, pi::PK + 2, pi::PK + 3, pi::PK + 4, pi::EXT, pi::EXT + 1, pi::EXT + 2, pi::EXT + 3]
            };
            for (p, &idx) in pins.iter().enumerate() {
                load(v, p as u8, Form::LoadPub(p as u8, idx as u8));
            }
        }
    }
}

#[inline]
fn dir<F: Fe>(cur: &[F; W_C], nxt: &[F; W_C]) -> F {
    cur[IDX] - F::cst(2) * nxt[IDX]
}

fn q_inputs<F: Fe>(cur: &[F; W_C], nxt: &[F; W_C], p: &[F; pi::COUNT]) -> QInputs<F> {
    QInputs {
        value: cur[VALUE],
        idx: cur[IDX],
        kind: cur[KIND],
        okind: cur[OKIND],
        rb: cur[RB],
        // t_exp is felt 1 of the T2b block, the next row's load at the T2a link.
        t_exp: nxt[L + 1],
        zero_flag: cur[KIND],
        delta: cur[IDX],
        b_exit: p[pi::B_EXIT],
        b_dep: p[pi::B_DEP],
        t_lo: p[pi::T_LO],
        t_hi: p[pi::T_HI],
        c_note: p[pi::C_NOTE],
        v_min: p[pi::V_MIN],
    }
}

/// The value of one event's expression.
pub fn eval_form<F: Fe>(form: Form, cur: &[F; W_C], nxt: &[F; W_C], p: &[F; pi::COUNT]) -> F {
    let one = F::one();
    let o = cur[OKIND];
    let rb = cur[RB];
    match form {
        Form::StateZero(k) => nxt[S + k as usize],
        Form::StateConst(k, c) => nxt[S + k as usize] - F::cst(c),
        Form::StateCont(k) => nxt[S + k as usize] - cur[S + k as usize],
        Form::StateT2Domain => nxt[S + 9] - F::cst(dom::CLAIMOWNER) - F::cst(dom::ENVOWNER - dom::CLAIMOWNER) * is_ok2(o),
        Form::StateNfDomain => nxt[S + 9] - F::cst(dom::NF) - is_oknz(o),
        Form::Row0State(k, c) => cur[S + k as usize] - F::cst(c),
        Form::Row0Load(k, c) => cur[L + k as usize] - F::cst(c),
        Form::Row0Balance => cur[BAL],
        Form::LoadConst(k, c) => nxt[L + k as usize] - F::cst(c),
        Form::LoadCol { pos, col, next } => {
            nxt[L + pos as usize] - if next { nxt[col as usize] } else { cur[col as usize] }
        }
        Form::LoadPub(k, idx) => nxt[L + k as usize] - p[idx as usize],
        Form::LoadState(k, lane) => nxt[L + k as usize] - cur[S + lane as usize],
        Form::LoadTag => nxt[L + 2] - (cur[KIND] + F::cst(2) * o),
        Form::LoadTagOut => nxt[L + 2] - F::cst(2) * o,
        Form::LoadClaimOrTakeBack(k) => {
            let k = k as usize;
            tpl::claim_or_take_back(o, rb, nxt[L + k], p[pi::PK + k], cur[S + k])
        }
        Form::LoadClaim4 => tpl::claim_only(o, rb, nxt[L + 4], p[pi::PK + 4]),
        Form::LoadRefundOrDraw(k) => tpl::refund_or_draw(o, rb, nxt[L + k as usize], cur[S + k as usize - 5]),
        Form::LoadRefundOrDraw3 => tpl::refund_or_draw(o, rb, nxt[L], cur[AUX + 3]),
        Form::LoadOwner(k) => {
            let k = k as usize;
            nxt[L + k] - cur[S + k] - is_ok0(o) * (cur[AUX + k] - cur[S + k])
        }
        Form::LoadNfHead(k) => {
            let k = k as usize;
            nxt[L + k] - cur[S + k] - is_ok0(o) * (cur[NK + k] - cur[S + k])
        }
        Form::LoadNfBeta { pos, beta } => nxt[L + pos as usize] - is_ok0(o) * cur[BETA + beta as usize],
        Form::LoadPathLeft(k) => (one - dir(cur, nxt)) * (nxt[L + k as usize] - cur[AUX + k as usize]),
        Form::LoadPathRight(k) => dir(cur, nxt) * (nxt[L + 4 + k as usize] - cur[AUX + k as usize]),
        Form::GroupLoad { col, lane } => nxt[col as usize] - cur[S + lane as usize],
        Form::DigestPub { lane, idx } => cur[S + lane as usize] - p[idx as usize + lane as usize],
        Form::Membership(k) => (cur[VALUE] + o) * (cur[S + k as usize] - p[pi::ROOT + k as usize]),
        Form::Range(q) => cur[RACC] - tpl::quantity(q, &q_inputs(cur, nxt, p)),
        Form::KindBool => tpl::boolean(cur[KIND]),
        Form::RbBool => tpl::boolean(rb),
        Form::OkindDomain => tpl::okind_domain(o),
        Form::RbWithOkind => tpl::rb_only_with_okind(rb, o),
        Form::KindWithOkind => tpl::kind_only_with_okind0(cur[KIND], o),
        Form::ZeroFlagOnZero => tpl::zero_flag_on_zero(cur[KIND], cur[VALUE]),
        Form::BalAdd => nxt[BAL] - tpl::balance_add(cur[BAL], cur[VALUE]),
        Form::BalSub => nxt[BAL] - tpl::balance_sub(cur[BAL], cur[VALUE]),
        Form::BalSubDelta => nxt[BAL] - tpl::balance_sub(cur[BAL], cur[IDX]),
        Form::BalFinal => tpl::balance_final(cur[BAL], p[pi::V_OUT], p[pi::FEE]),
        Form::DummyIndex => cur[IDX] * (one - (cur[VALUE] + o) * cur[L]),
        Form::IdxZero => cur[IDX],
        Form::KindPath => nxt[KIND] - F::cst(2),
        Form::DirBool => tpl::boolean(dir(cur, nxt)),
    }
}

// ---- the composition ----------------------------------------------------------------------
fn state<F: Fe>(row: &[F; W_C]) -> [F; 12] {
    core::array::from_fn(|k| row[S + k])
}

/// The 12 round constraints (lane k): the load, full and partial transitions,
/// each under its period-32 selector. Not inlined on SBF: over F_p^4 its
/// temporaries would push `transition_values` past the 4 KB frame (lane ext4).
#[cfg_attr(target_os = "solana", inline(never))]
pub fn round_constraints<F: Fe>(per: &Periodic<F>, cur: &[F; W_C], nxt: &[F; W_C]) -> [F; 12] {
    let s = state(cur);
    let block: [F; 8] = core::array::from_fn(|k| cur[L + k]);
    let e_load = p2::load_step(&s, &block);
    let e_full = p2::full_step(&s, &per.rc);
    let e_part = p2::partial_step(&s, per.rc[0]);
    core::array::from_fn(|k| {
        let n = nxt[S + k];
        per.load * (n - e_load[k]) + per.full * (n - e_full[k]) + per.part * (n - e_part[k])
    })
}

/// The path flag's selector: a link between two Merkle levels.
#[inline]
pub fn path_selector<F: Fe>(per: &Periodic<F>, cur: &[F; W_C], nxt: &[F; W_C]) -> F {
    per.link * is_path(cur[KIND]) * is_path(nxt[KIND])
}

/// Transition constraints in all.
pub const NUM_TRANSITION: usize = C_EVENT;

/// The value of every transition constraint (ids `C_ROUND` .. `C_EVENT`) on
/// one frame, before the division by Z_T. `reset` is the product of
/// (x - g^r) over each carry group's reset links.
#[cfg_attr(target_os = "solana", inline(never))]
pub fn transition_values<F: Fe>(per: &Periodic<F>, reset: &[F; CARRY_GROUPS.len()], cur: &[F; W_C], nxt: &[F; W_C]) -> [F; NUM_TRANSITION] {
    let mut v = [F::zero(); NUM_TRANSITION];
    let rounds = round_constraints(per, cur, nxt);
    v[C_ROUND..C_ROUND + 12].copy_from_slice(&rounds);
    let psel = path_selector(per, cur, nxt);
    let mut id = C_CARRY;
    for (g, grp) in CARRY_GROUPS.iter().enumerate() {
        let mut gate = reset[g];
        if grp.path_free {
            gate = gate * (F::one() - psel);
        }
        for c in grp.start..grp.start + grp.len {
            v[id] = (nxt[c] - cur[c]) * gate;
            id += 1;
        }
    }
    debug_assert_eq!(id, C_RANGE_ACC);
    let d_next = nxt[D0] + F::cst(2) * nxt[D1];
    v[C_RANGE_ACC] = per.acc * (nxt[RACC] - tpl::accumulate(cur[RACC], nxt[D0], nxt[D1]))
        + per.hold * (nxt[RACC] - cur[RACC])
        + per.link * (nxt[RACC] - d_next);
    v[C_BIT0] = per.dig * tpl::boolean(cur[D0]);
    v[C_BIT1] = per.dig * tpl::boolean(cur[D1]);
    let d = dir(cur, nxt);
    for k in 0..8 {
        v[C_PATH_STATE + k] = psel * nxt[S + k];
    }
    for k in 0..4 {
        v[C_PATH_STATE + 8 + k] = psel * (nxt[S + 8 + k] - F::cst(IV_MERKLE[k]));
    }
    for k in 0..4 {
        v[C_PATH_LOAD + k] = psel * (F::one() - d) * (nxt[L + k] - cur[S + k]);
        v[C_PATH_LOAD + 4 + k] = psel * d * (nxt[L + 4 + k] - cur[S + k]);
    }
    v[C_PATH_DIR] = psel * tpl::boolean(d);
    v
}

/// q at one point (the composition polynomial's value there).
#[cfg_attr(target_os = "solana", inline(never))]
pub fn composition<F: Fe>(ctx: &Ctx<F>, cur: &[F; W_C], nxt: &[F; W_C], p: &[F; pi::COUNT], alphas: &[Ext]) -> Ext {
    composition_transitions(ctx, cur, nxt, alphas) + composition_events(ctx, cur, nxt, p, alphas, 0, NUM_EVENT_ROWS)
}

/// The transition part of [`composition`]: sum_id alpha_id C_id / Z_T.
#[cfg_attr(target_os = "solana", inline(never))]
pub fn composition_transitions<F: Fe>(ctx: &Ctx<F>, cur: &[F; W_C], nxt: &[F; W_C], alphas: &[Ext]) -> Ext {
    let mut t = Ext::ZERO;
    for (id, c) in transition_values(&ctx.per, &ctx.reset, cur, nxt).iter().enumerate() {
        t += c.weigh(alphas[id]);
    }
    t * ctx.zt_inv.weigh(Ext::ONE)
}

/// The event part of [`composition`] over the event rows `first..end`, each
/// over its own row: [`composition`] is the transition part plus this over
/// 0..NUM_EVENT_ROWS, so a verifier can split phase 2 across transactions.
#[cfg_attr(target_os = "solana", inline(never))]
pub fn composition_events<F: Fe>(
    ctx: &Ctx<F>,
    cur: &[F; W_C],
    nxt: &[F; W_C],
    p: &[F; pi::COUNT],
    alphas: &[Ext],
    first: usize,
    end: usize,
) -> Ext {
    let mut q = Ext::ZERO;
    for e in first..end.min(NUM_EVENT_ROWS) {
        let mut row = Ext::ZERO;
        events(e, |ch, form| {
            row += eval_form(form, cur, nxt, p).weigh(alphas[C_EVENT + ch]);
        });
        q += row * ctx.ev_inv[e].weigh(Ext::ONE);
    }
    q
}
