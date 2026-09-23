# p01-ext3

The Goldilocks field F_p, p = 2^64 - 2^32 + 1, and its cubic extension F_p^3 = F_p[x]/(x^3 - x - 1), for Protocol 01 v2 (profile R, founder decision D1 of 2026-09-23). All v2 Fiat-Shamir challenges live in F_p^3.

- `#![no_std]`, `#![forbid(unsafe_code)]`, no dependencies, no heap, no floating point, no randomness. Builds for the host, for `wasm32-unknown-unknown` and for `sbpf-solana-solana` (platform tools rustc 1.89).
- `Felt` and `Ext3` are canonical by construction: the inner values are private, and every decoder refuses a limb >= p instead of reducing it (audit F28).
- Multiplication is Karatsuba (6 base multiplies). WP0f measured 663.17 CU per multiply on SBF, against 845.10 CU for schoolbook. `mul_schoolbook` is kept only as an independent path for tests and timing.
- Operations: add, sub, neg, double, mul, square (5 base multiplies), mul by a base scalar, Frobenius and Frobenius^2, norm, inverse (by the norm: a^-1 = phi(a)·phi^2(a) / N(a)), exponentiation by a u64 or by little-endian limbs, and the canonical 24-byte encoding (c0 ‖ c1 ‖ c2, u64 little-endian).
- Not constant-time: values drive branches. This is fine for the verifier, which handles only public data.

## Why x^3 - x - 1 is irreducible over F_p

A cubic that factors over a field has a factor of degree 1, which means it has a root in that field. Because p is prime, x^p - x is the product of (x - a) over all a in F_p. So the roots of f in F_p are exactly the roots of gcd(x^p - x, f), and

  f is irreducible  ⇔  gcd(x^p - x mod f, f) is a nonzero constant.

This is computed in two independent places:

1. **Rust** (`src/irreducible.rs`, test `modulus_is_irreducible_by_computation`). x^p mod f is computed by square-and-multiply in the ring F_p[x]/(f), then Euclid's algorithm runs over F_p. The result is gcd degree 0. Rabin's second clause for n = 3 also holds: x^(p^3) ≡ x (mod f). Controls on reducible cubics check that the same code counts roots exactly: x^3 - x gives 3, (x-1)(x-2)(x-3) gives 3, and (x-1)(x^2-7) gives 1.
2. **Python** (`reference/ext3_ref.py`, integer polynomial arithmetic, no shared code). It computes gcd(x^p - x, f) = 1 and x^(p^3) mod f = x, and checks that p is prime by deterministic Miller-Rabin. It adds a discriminant cross-check: disc(f) = -4·(-1)^3 - 27·(-1)^2 = -23, and -23 is a square mod p. A non-square discriminant would force exactly one root.

Hence |F_p^3| = p^3 ≈ 2^192. The tests also check a^(p^3 - 1) = 1 for random a, and that Fermat inversion agrees with norm inversion.

## Frobenius constants

x^p = 10615703402128488253 + 10050274602728160328·x + 11746561000929144102·x^2, and x^(2p) = (x^p)^2. They are pinned in `src/ext3.rs` and checked three ways: by exponentiation in Rust, by the Python reference, and against the constants published in winterfell (`math/src/field/f64/mod.rs`, "computed using SageMath", https://raw.githubusercontent.com/facebook/winterfell/main/math/src/field/f64/mod.rs).

## Tests

- `field_axioms`: proptest, 2048 cases per property. Covers the ring and field axioms, Karatsuba = schoolbook = the u128 reference, square = mul, the base embedding, inverse, the Frobenius automorphism of order 3, norm multiplicativity, exponent laws, phi(a) = a^p, and the group order p^3 - 1.
- `irreducibility_and_vectors`: primality of p, irreducibility, reducible controls, Frobenius constants, and 32 vector rows from the Python reference. `modulus_poly_is_the_ring_relation` ties the proof to the ring: the polynomial the gcd runs on (`irreducible::MODULUS_POLY`) must satisfy X^3 + f2·X^2 + f1·X + f0 = 0 in `Ext3`.
- `serialization`: round-trips; every non-canonical limb is refused in each position; wrong lengths are refused.
- `winterfell_differential`: an 8192-case proptest against winter-math 0.10.2 plus a 200,000-pair sweep. Every disagreement is settled by the u128 reference, and p01-ext3 must always match it. Two pinned repros cover the winter-math defect: `square` and silent `mul`.

## winter-math finding (for WP4)

winter-math 0.10.2 computes wrong extension-field values, and **overflow checks are not a safety net**: its cubic `mul` returns a wrong product without any panic, even with `overflow-checks = true`. The same code (`add`, `sub`, `double`, and the `ExtensibleField<3>` `mul` and `square`) is on winterfell main (0.13.1), fetched 2026-09-23.

- Root cause, in the f64 field: `double()` can return a non-canonical internal Montgomery value (here M + 1).
- Cubic `square` then **adds** that value. `Add` computes `M - rhs.0` with a plain `-`. With overflow checks on, this panics; without them, the result is off by 1. Pinned by `winter_math_0_10_2_double_defect_minimal_repro`: a = 1 + (2^32-1)·x + 2^63·x^2, a^2.
- Cubic `mul` computes `... - a1b1.double() - a0b0`, so it **subtracts** that value. `Sub` uses `overflowing_sub`/`wrapping_sub`, so nothing panics, with or without overflow checks. The product is silently off by 1. Example: a = 2 + (2^32-1)·x, b = 1 + 2^63·x + (2^32-1)·x^2. winter-math returns c1 = 4294967295; p01-ext3, the u128 reference and an independent Python fold all return 4294967294. This is pinned by `winter_math_0_10_2_mul_is_silently_wrong`, which checks every intermediate value. The step `0 - (M + 1)` leaves the internal value 2^64 - 1.
- Scope on an edge set of 19 values per limb (6,859 elements, every ordered pair), release build:
  - **with overflow checks on**: `mul` is wrong on 21,600 of 47,045,881 pairs with **0 panics**; `square` panics on 266 of 6,859 elements;
  - with overflow checks off: `mul` is wrong on the same 21,600 pairs; `square` is wrong on 226 elements.
  - Source: `v2-run/logs/wp3/w1-scope-r2.log`, with the step-by-step trace in `w1-trace-r2.log`. The verifiers found the same pattern on their own edge set: 11,192 of 6,721,820 `mul` pairs wrong, 0 panics.
- In 200,000 uniform random pairs the defect never appeared. It needs edge-shaped limbs, and a prover does meet those: small constants, 2^32 - 1, 2^63, p - 1.

Consequence: a v2 prover built on winter-math can silently produce wrong extension products whatever its overflow-check setting. The only visible failure is a panic, and only in `square`. The recommendation is to use `p01-ext3` in the prover as well; the other option is to patch winter-math and add a differential test on edge sets. In this workspace, winter-math is only a dev-dependency oracle, and its overflow checks are off so that the differential can settle each disagreement against the u128 reference.

## Regenerating the vectors

    python reference/ext3_ref.py tests/data/py_vectors.rs
