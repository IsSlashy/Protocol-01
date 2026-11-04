//! `template::balance` is what its doc says: the C10 balance
//! v_1 + v_2 - v'_1 - v'_2 - v_out - fee - delta, which is where the AIR's running balance
//! chain ends (`balance_add` at each input, `balance_sub` at each output and at delta,
//! `balance_final` against v_out and fee: instance.rs, Tag::Bal(0..6)). No code of the
//! sources calls it. template_enumeration uses it to pick the honest delta and skips every
//! case the constraints refuse, so a wrong `balance` there only shrinks the enumeration.
//! It is held to the chain here (T1 pass 2 of the L1 lane, 2026-11-04: the three `-` in
//! front of v_out, fee and delta survived, rows 76-78 of vjs-pass2-b).
use p01_compact_v2::{Felt, MODULUS}; // T7 merge: V61 (was p01_ext3; the base field is unchanged)
use p01_vjs::template::{balance, balance_add, balance_final, balance_sub};

fn f(v: u64) -> Felt {
    Felt::from_u64_reduced(v)
}

/// The AIR's chain, in the order of its events, from a zero start.
fn chain(a: [Felt; 7]) -> Felt {
    let [v1, v2, w1, w2, v_out, fee, delta] = a;
    let b = balance_add(Felt::ZERO, v1);
    let b = balance_add(b, v2);
    let b = balance_sub(b, w1);
    let b = balance_sub(b, w2);
    let b = balance_sub(b, delta);
    balance_final(b, v_out, fee)
}

#[test]
fn balance_is_where_the_running_chain_ends() {
    let mut s = 0x2545_f491_4f6c_dd1du64;
    let mut next = || {
        s ^= s << 13;
        s ^= s >> 7;
        s ^= s << 17;
        f(s)
    };
    for _ in 0..4096 {
        let a: [Felt; 7] = core::array::from_fn(|_| next());
        assert_eq!(
            balance(a[0], a[1], a[2], a[3], a[4], a[5], a[6]),
            chain(a),
            "{a:?}"
        );
    }
}

#[test]
fn balance_is_zero_exactly_when_the_inputs_pay_outputs_fee_and_delta() {
    let minus_one = f(MODULUS - 1);
    // 10 + 5 = 3 + 4 + 2 + 1 + 5
    assert_eq!(
        balance(f(10), f(5), f(3), f(4), f(2), f(1), f(5)),
        Felt::ZERO
    );
    // each term off by one, read with its sign
    assert_eq!(balance(f(11), f(5), f(3), f(4), f(2), f(1), f(5)), f(1));
    assert_eq!(balance(f(10), f(6), f(3), f(4), f(2), f(1), f(5)), f(1));
    assert_eq!(
        balance(f(10), f(5), f(4), f(4), f(2), f(1), f(5)),
        minus_one
    );
    assert_eq!(
        balance(f(10), f(5), f(3), f(5), f(2), f(1), f(5)),
        minus_one
    );
    assert_eq!(
        balance(f(10), f(5), f(3), f(4), f(3), f(1), f(5)),
        minus_one
    );
    assert_eq!(
        balance(f(10), f(5), f(3), f(4), f(2), f(2), f(5)),
        minus_one
    );
    assert_eq!(
        balance(f(10), f(5), f(3), f(4), f(2), f(1), f(6)),
        minus_one
    );
}
