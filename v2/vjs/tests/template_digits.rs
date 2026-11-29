//! `template::digits_value` is what its doc says: the range accumulator's value after
//! W/2 steps of `accumulate` (digit 0 the most significant, a digit b0 + 2 b1). No code
//! of the repository calls it today; it is the template's reference reading of the
//! digits, so it is held to the accumulator here (T1 pass 2 of the L1 lane, 2026-11-04:
//! both `+` of its step survived).
use p01_compact_v2::Felt; // T7 merge: V61 (was p01_ext3::Felt; the base field is unchanged)
use p01_vjs::template::{accumulate, digits_value};

fn f(v: u64) -> Felt {
    Felt::from_u64_reduced(v)
}

#[test]
fn digits_value_is_the_accumulator_after_every_digit() {
    let mut s = 0x9e37_79b9_7f4a_7c15u64;
    for len in [2usize, 4, 8, 20, 40, 80] {
        for _ in 0..64 {
            let bits: Vec<Felt> = (0..len)
                .map(|_| {
                    s ^= s << 13;
                    s ^= s >> 7;
                    s ^= s << 17;
                    f(s & 1)
                })
                .collect();
            let mut acc = Felt::ZERO;
            for d in bits.chunks(2) {
                acc = accumulate(acc, d[0], d[1]);
            }
            assert_eq!(digits_value(&bits), acc, "{len} bits");
        }
    }
}

#[test]
fn digits_value_reads_base_four_most_significant_first() {
    // digits 1, 2, 3 (b0 + 2 b1 each): 1 * 16 + 2 * 4 + 3 = 27
    assert_eq!(digits_value(&[1, 0, 0, 1, 1, 1].map(f)), f(27));
    // twenty digits of 3: 4^20 - 1
    assert_eq!(digits_value(&[f(1); 40]), f((1u64 << 40) - 1));
    assert_eq!(digits_value::<Felt>(&[]), Felt::ZERO);
}
