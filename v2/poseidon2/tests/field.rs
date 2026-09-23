//! Goldilocks arithmetic against u128 `%` (the obvious, slow reference).
#![allow(clippy::needless_range_loop, clippy::manual_is_multiple_of, clippy::manual_repeat_n, clippy::assertions_on_constants, clippy::doc_lazy_continuation)] // test code: index-heavy linear algebra

use p01_poseidon2::field::{add, mul, pow7, reduce128, sub, P};

fn edge() -> Vec<u64> {
    let mut v = vec![0, 1, 2, 3, P - 1, P - 2, 1 << 32, (1 << 32) - 1, (1 << 32) + 1, 1 << 63, P - (1 << 32)];
    let mut x: u64 = 0x9e3779b97f4a7c15;
    for _ in 0..200 {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        v.push(x % P);
    }
    v
}

#[test]
fn add_sub_mul_match_u128_reference() {
    let v = edge();
    for &a in &v {
        for &b in &v {
            let (a1, b1) = (a as u128, b as u128);
            let p = P as u128;
            assert_eq!(add(a, b) as u128, (a1 + b1) % p, "add {a:#x} {b:#x}");
            assert_eq!(sub(a, b) as u128, (a1 + p - b1) % p, "sub {a:#x} {b:#x}");
            assert_eq!(mul(a, b) as u128, (a1 * b1) % p, "mul {a:#x} {b:#x}");
        }
    }
}

#[test]
fn reduce128_matches_u128_reference_on_full_range() {
    let v = edge();
    let p = P as u128;
    for &a in &v {
        for &b in &v {
            let x = ((a as u128) << 64) | (b as u128);
            assert_eq!(reduce128(x) as u128, x % p);
        }
    }
    assert_eq!(reduce128(u128::MAX) as u128, u128::MAX % p);
}

#[test]
fn pow7_matches_repeated_mul() {
    for a in edge() {
        let mut r = 1u64;
        for _ in 0..7 {
            r = mul(r, a);
        }
        assert_eq!(pow7(a), r);
    }
}

// ---- Round 3 (verifier probe p10): `add` and `sub` require canonical inputs. On a non-canonical
// input they returned a wrong or non-canonical value silently (add(u64::MAX, u64::MAX) =
// 0xfffffffd, true residue 0x1fffffffc; sub(u64::MAX, 0) = u64::MAX). They now check the
// precondition with `debug_assert!` (debug builds and tests; no cost in release). The functions
// documented as total (`canonical`, `reduce128`, `mul`, `pow7`) are checked on non-canonical
// inputs against u128 `%`.

#[cfg(debug_assertions)]
fn panics(f: impl FnOnce() -> u64 + std::panic::UnwindSafe) -> bool {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(|_| {}));
    let r = std::panic::catch_unwind(f);
    std::panic::set_hook(prev);
    r.is_err()
}

#[test]
#[cfg(debug_assertions)]
fn add_and_sub_refuse_non_canonical_inputs_in_debug_builds() {
    for bad in [P, P + 1, u64::MAX] {
        assert!(panics(move || add(bad, 0)), "add({bad:#x}, 0)");
        assert!(panics(move || add(0, bad)), "add(0, {bad:#x})");
        assert!(panics(move || sub(bad, 0)), "sub({bad:#x}, 0)");
        assert!(panics(move || sub(0, bad)), "sub(0, {bad:#x})");
    }
    // the verifier's p10 values
    assert!(panics(|| add(u64::MAX, u64::MAX)));
    assert!(panics(|| sub(u64::MAX, 0)));
    // p - 1 is accepted
    assert!(!panics(|| add(P - 1, P - 1)));
    assert!(!panics(|| sub(0, P - 1)));
}

#[test]
fn total_functions_are_correct_on_non_canonical_inputs() {
    use p01_poseidon2::field::canonical;
    let p = P as u128;
    let vals = [P, P + 1, P + 12345, u64::MAX - 1, u64::MAX, 0, 1, P - 1];
    for &a in &vals {
        assert_eq!(canonical(a) as u128, a as u128 % p, "canonical {a:#x}");
        for &b in &vals {
            assert_eq!(mul(a, b) as u128, (a as u128 * b as u128) % p, "mul {a:#x} {b:#x}");
        }
        let a7 = (0..7).fold(1u128, |acc, _| acc * (a as u128 % p) % p);
        assert_eq!(pow7(a) as u128, a7, "pow7 {a:#x}");
    }
}

#[test]
fn permute_is_defined_on_residues_as_spec_documents() {
    // SPEC.md, "Canonical inputs only", exception: the raw permutation acts on residues mod p.
    use p01_poseidon2::permutation::permute;
    let mut a = [0u64; 12];
    let mut b = [0u64; 12];
    a[0] = P;
    permute(&mut a);
    permute(&mut b);
    assert_eq!(a, b);
    let mut c = [u64::MAX; 12];
    let mut e = [u64::MAX - P; 12];
    permute(&mut c);
    permute(&mut e);
    assert_eq!(c, e);
    assert!(c.iter().all(|&x| x < P));
}
