//! The value template (SPEC-DELTA-V2-VALUE 11 item 2): the range-checked
//! quantities, the flag constraints and the balance of the VJS, written once
//! for any [`Fe`], with the range width a parameter.
//!
//! The AIR (`constraints.rs`) calls these functions at W = 40 for its range
//! compares, flag checks and balance events; the exhaustive enumeration at
//! W = 4 (`tests/template_enumeration.rs`) and the SMT-LIB emitter at W = 40
//! (`smt.rs`) call the same functions, and `tests/template_source.rs` holds the
//! AIR's rendering of them to the emitter's, byte for byte.
//!
//! A range check of width W is: Q = sum of W/2 base-4 digits d_j 4^(W/2 - 1 - j),
//! each digit d_j = b_(2j) + 2 b_(2j+1) with both bits boolean. In the AIR the
//! sum is the accumulator recurrence of one slot (rows 0 to 19,
//! [`accumulate`]); here it is [`digits_value`].

use crate::fe::{is_ok0, Fe};

/// The range width of the AIR: 20 digits of 2 bits.
pub const W_AIR: u32 = 40;

/// The grace G of a monthly envelope (founder decision 92, 2026-10-07), in slots: from t_due + G the subscriber may
/// take back an envelope nobody drew (rb 2). 30 days of 400 ms slots. The draw (rb 1) stays open from t_due; both
/// spend the one nullifier, so a drawn period can never be taken back.
pub const GRACE_SLOTS: u64 = 6_480_000;

/// Every quantity the AIR range-checks, by what it bounds.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Quantity {
    /// v_i of an input (C9).
    InputValue,
    /// B_exit - 1 - idx_i (C7): idx_i < B_exit.
    Maturity,
    /// kind_i (B_dep - 1 - idx_i) (C7): a deposit-kind input sits below B_dep.
    DepositMaturity,
    /// [okind != 0] ([rb = 0](t_exp - t_hi - 1) + [rb = 1](t_lo - t_exp) + [rb = 2](t_lo - t_exp - G)) (C3, the
    /// envelope branches of SPEC-DELTA-SUBSCRIPTIONS 2.7 and the grace take-back of decision 92).
    Time,
    /// v'_j of an output (C9).
    OutputValue,
    /// C_note - v'_j (C9).
    Cap,
    /// (1 - z'_j)(v'_j - V_min): the output minimum (C9, D-V5).
    OutputMinimum,
    /// delta (C9).
    Delta,
    /// V_min - 1 - delta: the abandon term below V_min (C9, D-V5).
    Abandon,
}

pub const QUANTITIES: [Quantity; 9] = [
    Quantity::InputValue,
    Quantity::Maturity,
    Quantity::DepositMaturity,
    Quantity::Time,
    Quantity::OutputValue,
    Quantity::Cap,
    Quantity::OutputMinimum,
    Quantity::Delta,
    Quantity::Abandon,
];

/// The values a quantity is computed from, as the AIR holds them at the link
/// where the quantity is compared.
#[derive(Clone, Copy, Debug)]
pub struct QInputs<F> {
    pub value: F,
    pub idx: F,
    pub kind: F,
    pub okind: F,
    pub rb: F,
    pub t_exp: F,
    pub zero_flag: F,
    pub delta: F,
    pub b_exit: F,
    pub b_dep: F,
    pub t_lo: F,
    pub t_hi: F,
    pub c_note: F,
    pub v_min: F,
    /// G: [`GRACE_SLOTS`] in the AIR; the enumeration at small widths takes a small one.
    pub grace: F,
}

pub fn quantity<F: Fe>(q: Quantity, x: &QInputs<F>) -> F {
    let one = F::one();
    match q {
        Quantity::InputValue | Quantity::OutputValue => x.value,
        Quantity::Maturity => x.b_exit - one - x.idx,
        Quantity::DepositMaturity => x.kind * (x.b_dep - one - x.idx),
        Quantity::Time => {
            let br = branches(x.okind, x.rb);
            (br.claim + br.take_back) * (x.t_exp - x.t_hi - one)
                + (br.refund + br.draw) * (x.t_lo - x.t_exp)
                + br.grace * (x.t_lo - x.t_exp - x.grace)
        }
        Quantity::Cap => x.c_note - x.value,
        Quantity::OutputMinimum => (one - x.zero_flag) * (x.value - x.v_min),
        Quantity::Delta => x.delta,
        Quantity::Abandon => x.v_min - one - x.delta,
    }
}

/// The value of W/2 base-4 digits given as 2W bits (b_0, b_1 of digit 0 at the start,
/// digit 0 the most significant): what [`accumulate`] reaches after W/2 steps.
pub fn digits_value<F: Fe>(bits: &[F]) -> F {
    assert!(bits.len().is_multiple_of(2));
    let mut acc = F::zero();
    for d in bits.chunks(2) {
        acc = acc * F::cst(4) + d[0] + F::cst(2) * d[1];
    }
    acc
}

/// One step of the accumulator: acc' = 4 acc + (b0 + 2 b1).
pub fn accumulate<F: Fe>(acc: F, b0: F, b1: F) -> F {
    acc * F::cst(4) + b0 + F::cst(2) * b1
}

/// A bit: b (b - 1) = 0 (C11).
pub fn boolean<F: Fe>(b: F) -> F {
    b * (b - F::one())
}

/// okind takes 0, 1 and 2: o (o - 1)(o - 2) = 0 (C11, SPEC-DELTA-SUBSCRIPTIONS 2.7).
pub fn okind_domain<F: Fe>(o: F) -> F {
    o * (o - F::one()) * (o - F::cst(2))
}

/// rb takes 0 and 1, and 2 for an envelope only (the grace take-back, decision 92): rb (rb - 1)(rb - 2 [okind = 2]) = 0.
pub fn rb_domain<F: Fe>(rb: F, o: F) -> F {
    rb * (rb - F::one()) * (rb - F::cst(2) * crate::fe::is_ok2(o))
}

/// The branch selectors of an input on (okind, rb), polynomials of degree 2 (decision 92), exact on the six pairs
/// the flag constraints allow: (0, 0) a Styx-key note, (1, 0) claim, (1, 1) refund, (2, 0) take-back, (2, 1) draw,
/// (2, 2) the take-back after the grace. The six points lie on no conic, so each indicator is one quadratic.
#[derive(Clone, Copy, Debug)]
pub struct Branches<F> {
    pub claim: F,
    pub refund: F,
    pub take_back: F,
    pub draw: F,
    pub grace: F,
}

#[inline]
pub fn branches<F: Fe>(o: F, rb: F) -> Branches<F> {
    let one = F::one();
    let two = F::cst(2);
    let inv2 = F::felt(crate::fe::INV2);
    Branches {
        claim: (two - o) * (o - rb),
        refund: rb * (two - o),
        take_back: (o - rb) * (o - rb - one) * inv2,
        draw: rb * (o - rb),
        grace: rb * (rb - one) * inv2,
    }
}

/// rb [okind = 0] = 0 (C3): rb is 0 for a Styx-key note.
pub fn rb_only_with_okind<F: Fe>(rb: F, o: F) -> F {
    rb * is_ok0(o)
}

/// kind okind = 0 (C3): only a Styx-key note can come from a deposit.
pub fn kind_only_with_okind0<F: Fe>(kind: F, o: F) -> F {
    kind * o
}

/// z'_j v'_j = 0 (C9): a zero flag only on a zero output.
pub fn zero_flag_on_zero<F: Fe>(z: F, v: F) -> F {
    z * v
}

/// v_1 + v_2 - v'_1 - v'_2 - v_out - fee - delta (C10): must be 0.
#[allow(clippy::too_many_arguments)]
pub fn balance<F: Fe>(v1: F, v2: F, w1: F, w2: F, v_out: F, fee: F, delta: F) -> F {
    v1 + v2 - w1 - w2 - v_out - fee - delta
}

/// The running balance of the AIR, step by step: + v_i at each input, - v'_j
/// at each output, - delta; its last value must equal v_out + fee.
pub fn balance_add<F: Fe>(bal: F, v: F) -> F {
    bal + v
}
pub fn balance_sub<F: Fe>(bal: F, v: F) -> F {
    bal - v
}
pub fn balance_final<F: Fe>(bal: F, v_out: F, fee: F) -> F {
    bal - v_out - fee
}

/// The authority of the address-bound and envelope branches (C3, SPEC-DELTA-SUBSCRIPTIONS 2.7, decision 92), for
/// one felt of the digests compared:
/// claim (okind 1, rb 0) pk = PK; take-back (okind 2, rb 0, or rb 2 after the grace) pk = T1;
/// refund (okind 1, rb 1) o_ref = T1; draw (okind 2, rb 1) (o_ref, pk_4) = PK: the merchant's Ed25519 key fixed in
/// the envelope, whose signature over the statement the program checks (no Styx key draws, nobody redirects).
pub fn claim_or_take_back<F: Fe>(o: F, rb: F, pk: F, pk_pub: F, t1: F) -> F {
    let br = branches(o, rb);
    br.claim * (pk - pk_pub) + (br.take_back + br.grace) * (pk - t1)
}
/// Position 4 of T2: the claim's pk_4 = PK_4, the draw's merchant key limb 4 = PK_4.
pub fn claim_only<F: Fe>(o: F, rb: F, pk: F, pk_pub: F) -> F {
    let br = branches(o, rb);
    (br.claim + br.draw) * (pk - pk_pub)
}
pub fn refund_or_draw<F: Fe>(o: F, rb: F, o_ref: F, t1: F, pk_pub: F) -> F {
    let br = branches(o, rb);
    br.refund * (o_ref - t1) + br.draw * (o_ref - pk_pub)
}
