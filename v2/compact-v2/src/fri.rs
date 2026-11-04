//! Arity-2 FRI over F_p^4 (SPEC.md §6, §8).
//!
//! f(X) = f_e(X^2) + X·f_o(X^2). With f(y), f(-y) known:
//!   f_e(y^2) = (f(y) + f(-y)) / 2,   f_o(y^2) = (f(y) - f(-y)) / (2y),
//! and the next layer is f'(y^2) = f_e(y^2) + beta·f_o(y^2).

use crate::{Ext, Felt};

/// 1/2 mod p = (p + 1) / 2.
pub const INV_TWO: Felt = Felt::from_u64_reduced(0x7FFF_FFFF_8000_0001);

/// One fold. `lo` = f(y), `hi` = f(-y), `y_inv` = 1/y (y is the point of the
/// LOW pair slot), `beta` the layer's challenge. Returns f'(y^2).
/// Cost on SBF [D]: 1 extension multiply + 2 extension-by-base multiplies +
/// 2 extension add/sub + 1 base multiply, about 1.2k CU (WP0f primitives).
#[inline]
pub fn fold_pair(lo: Ext, hi: Ext, y_inv: Felt, beta: Ext) -> Ext {
    let even = (lo + hi).mul_base(INV_TWO);
    let odd = (lo - hi).mul_base(INV_TWO * y_inv);
    even + beta * odd
}

/// The final polynomial (ascending coefficients, `S::FINAL_POLY_LEN` of them)
/// at a base-field point, by Horner.
pub fn eval_final(coeffs: &[Ext], y: Felt) -> Ext {
    let mut acc = Ext::ZERO;
    let mut i = coeffs.len();
    while i > 0 {
        i -= 1;
        acc = acc.mul_base(y) + coeffs[i];
    }
    acc
}
