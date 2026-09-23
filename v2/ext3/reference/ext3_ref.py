#!/usr/bin/env python3
"""Independent reference for p01-ext3: F_p^3 = F_p[x]/(x^3 - x - 1), p = 2^64 - 2^32 + 1.

Written from the definitions only (polynomial arithmetic with Python integers,
no shared code with the Rust crate, no Sage). It does four things:

1. proves x^3 - x - 1 irreducible over F_p by computation (three checks);
2. derives the Frobenius constants x^p, x^(2p) and compares them with the
   constants published in winterfell (facebook/winterfell, math/src/field/f64/mod.rs,
   "coefficients were computed using SageMath");
3. emits test vectors (mul, square, inverse, frobenius, exponentiation,
   serialization) as a Rust source file that the crate's tests include;
4. prints everything it checked, so the run log is the evidence.

Usage: python ext3_ref.py <out_rust_vectors_file>
"""
import hashlib
import sys

P = 2**64 - 2**32 + 1
# f(x) = x^3 - x - 1, i.e. x^3 = x + 1.
F = [P - 1, P - 1, 0, 1]  # coefficients low -> high: -1, -1, 0, 1

# Published constants (winterfell main, math/src/field/f64/mod.rs, frobenius for [Self; 3]).
WINTERFELL_URL = "https://raw.githubusercontent.com/facebook/winterfell/main/math/src/field/f64/mod.rs"
WINTERFELL_X_P = (10615703402128488253, 10050274602728160328, 11746561000929144102)
WINTERFELL_X_2P = (6700183068485440220, 14531223735771536287, 8396469466686423992)


# ---------------------------------------------------------------- polynomials over F_p
def ptrim(a):
    a = [c % P for c in a]
    while a and a[-1] == 0:
        a.pop()
    return a


def pmul(a, b):
    if not a or not b:
        return []
    out = [0] * (len(a) + len(b) - 1)
    for i, x in enumerate(a):
        for j, y in enumerate(b):
            out[i + j] = (out[i + j] + x * y) % P
    return ptrim(out)


def pdivmod(a, b):
    a = ptrim(a)
    b = ptrim(b)
    assert b, "division by zero polynomial"
    inv_lead = pow(b[-1], P - 2, P)
    q = [0] * max(0, len(a) - len(b) + 1)
    r = a[:]
    while len(r) >= len(b) and r:
        shift = len(r) - len(b)
        coef = r[-1] * inv_lead % P
        q[shift] = coef
        for i, c in enumerate(b):
            r[i + shift] = (r[i + shift] - coef * c) % P
        r = ptrim(r)
    return ptrim(q), r


def pmod(a, m):
    return pdivmod(a, m)[1]


def pgcd(a, b):
    a, b = ptrim(a), ptrim(b)
    while b:
        a, b = b, pmod(a, b)
    # monic
    inv = pow(a[-1], P - 2, P)
    return [c * inv % P for c in a]


def ppowmod(base, e, m):
    result = [1]
    base = pmod(base, m)
    while e:
        if e & 1:
            result = pmod(pmul(result, base), m)
        base = pmod(pmul(base, base), m)
        e >>= 1
    return result


def padd(a, b):
    n = max(len(a), len(b))
    return ptrim([(a[i] if i < len(a) else 0) + (b[i] if i < len(b) else 0) for i in range(n)])


def psub(a, b):
    n = max(len(a), len(b))
    return ptrim([(a[i] if i < len(a) else 0) - (b[i] if i < len(b) else 0) for i in range(n)])


# ---------------------------------------------------------------- field elements as 3-tuples
def el(t):
    return ptrim(list(t))


def tup(poly):
    poly = pmod(poly, F)
    poly = poly + [0] * (3 - len(poly))
    return tuple(poly[:3])


def emul(a, b):
    return tup(pmul(el(a), el(b)))


def epow(a, e):
    return tup(ppowmod(el(a), e, F))


def einv(a):
    # a^(p^3 - 2): valid because F_p[x]/(f) is a field of order p^3 (checked below).
    return epow(a, P**3 - 2)


def frob(a):
    return epow(a, P)


def to_bytes(a):
    return b"".join(c.to_bytes(8, "little") for c in a)


# ---------------------------------------------------------------- 1. irreducibility
def is_prime_64(n):
    # Deterministic Miller-Rabin for n < 3.3e24 with the first 12 prime bases.
    if n < 2:
        return False
    bases = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37]
    d, r = n - 1, 0
    while d % 2 == 0:
        d //= 2
        r += 1
    for a in bases:
        if a % n == 0:
            continue
        x = pow(a, d, n)
        if x in (1, n - 1):
            continue
        for _ in range(r - 1):
            x = x * x % n
            if x == n - 1:
                break
        else:
            return False
    return True


def irreducibility():
    x = [0, 1]
    lines = []
    # (0) p is prime, so F_p is a field and x^p - x = prod_{a in F_p} (x - a).
    ok_0 = is_prime_64(P) and P - 1 == 2**32 * (2**32 - 1)
    lines.append(f"p prime (deterministic Miller-Rabin, 12 bases): {is_prime_64(P)}")
    # (a) gcd(x^p - x, f) = 1  <=>  f has no root in F_p. A reducible cubic has a linear
    #     factor, so for degree 3 this alone proves irreducibility.
    xp = ppowmod(x, P, F)
    g = pgcd(psub(xp, x), F)
    lines.append(f"x^p mod f = {xp}")
    lines.append(f"gcd(x^p - x, f) = {g}  (degree {len(g) - 1})")
    ok_a = g == [1]
    # (b) Rabin: x^(p^3) = x mod f (f divides x^(p^3) - x). With (a) this is Rabin's test for n = 3.
    xp3 = ppowmod(x, P**3, F)
    ok_b = xp3 == [0, 1]
    lines.append(f"x^(p^3) mod f = {xp3}")
    # (c) discriminant cross-check. For x^3 + a x + b, disc = -4a^3 - 27b^2; here a = b = -1
    #     so disc = 4 - 27 = -23. If disc were a non-square, f would have exactly one root
    #     (so be reducible). A square disc means 0 or 3 roots; (a) says 0.
    disc = (-23) % P
    legendre = pow(disc, (P - 1) // 2, P)
    ok_c = legendre == 1
    lines.append(f"Legendre(-23 | p) = {'1 (square)' if legendre == 1 else legendre}")
    # (d) brute check that 0 and small values are not roots (sanity, not proof)
    small_roots = [r for r in range(0, 100000) if (r**3 - r - 1) % P == 0]
    lines.append(f"roots among 0..99999: {small_roots}")
    return ok_0 and ok_a and ok_b and ok_c, lines, xp


# ---------------------------------------------------------------- vectors
def prng_elements(n, tag):
    out = []
    i = 0
    while len(out) < n:
        h = hashlib.sha256(tag + i.to_bytes(4, "little")).digest()
        i += 1
        limbs = [int.from_bytes(h[8 * k: 8 * k + 8], "little") for k in range(3)]
        if any(l >= P for l in limbs):
            continue
        out.append(tuple(limbs))
    return out


def main():
    out_path = sys.argv[1]
    ok, lines, xp = irreducibility()
    print("== irreducibility of f(x) = x^3 - x - 1 over F_p, p = 2^64 - 2^32 + 1 =", P)
    for l in lines:
        print("  " + l)
    print("  IRREDUCIBLE:", ok)
    assert ok

    x = (0, 1, 0)
    x_p = frob(x)
    x_2p = emul(x_p, x_p)
    print("== Frobenius constants")
    print("  x^p  =", x_p)
    print("  x^2p =", x_2p)
    print("  winterfell published x^p  =", WINTERFELL_X_P, "match:", x_p == WINTERFELL_X_P)
    print("  winterfell published x^2p =", WINTERFELL_X_2P, "match:", x_2p == WINTERFELL_X_2P)
    print("  source:", WINTERFELL_URL)
    assert x_p == WINTERFELL_X_P and x_2p == WINTERFELL_X_2P
    x_p2 = frob(x_p)
    x_2p2 = emul(x_p2, x_p2)
    assert frob(x_p2) == x, "phi^3 must be the identity on x"

    # field order sanity: a^(p^3-1) = 1 on a few elements
    for a in prng_elements(4, b"p01-ext3-order"):
        assert epow(a, P**3 - 1) == (1, 0, 0)
    print("== a^(p^3 - 1) = 1 on 4 pseudo-random elements: ok")

    A = prng_elements(24, b"p01-ext3-vec-a")
    B = prng_elements(24, b"p01-ext3-vec-b")
    # edge elements
    edges = [(0, 0, 0), (1, 0, 0), (0, 1, 0), (0, 0, 1), (P - 1, P - 1, P - 1),
             (P - 1, 0, 0), (2**32, 2**32 - 1, 2**63), (P - 2**32, 1, P - 1)]
    A = edges + A
    B = list(reversed(edges)) + B
    E = 0x1234_5678_9ABC_DEF0_0FED_CBA9_8765_4321_1122_3344_5566_7788  # 192-bit exponent
    rows = []
    for a, b in zip(A, B):
        prod = emul(a, b)
        sq = emul(a, a)
        inv = einv(a) if a != (0, 0, 0) else None
        if inv is not None:
            assert emul(a, inv) == (1, 0, 0)
        fr = frob(a)
        pw = epow(a, E)
        rows.append((a, b, prod, sq, inv, fr, pw))

    def lit(t):
        return "[" + ", ".join(f"0x{c:016x}" for c in t) + "]"

    with open(out_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write("// @generated by v2/ext3/reference/ext3_ref.py. Do not edit.\n")
        fh.write("// Independent Python reference (integer polynomial arithmetic mod x^3 - x - 1).\n\n")
        fh.write(f"pub const PY_X_P: [u64; 3] = {lit(x_p)};\n")
        fh.write(f"pub const PY_X_2P: [u64; 3] = {lit(x_2p)};\n")
        fh.write(f"pub const PY_X_P2: [u64; 3] = {lit(x_p2)};\n")
        fh.write(f"pub const PY_X_2P2: [u64; 3] = {lit(x_2p2)};\n")
        e_limbs = [(E >> (64 * i)) & (2**64 - 1) for i in range(3)]
        fh.write(f"pub const PY_EXP_LIMBS: [u64; 3] = {lit(e_limbs)};\n\n")
        fh.write("/// (a, b, a*b, a^2, a^-1 (zero row: all-zero), frobenius(a), a^E, bytes(a) hex)\n")
        fh.write("pub const PY_ROWS: &[([u64; 3], [u64; 3], [u64; 3], [u64; 3], [u64; 3], [u64; 3], [u64; 3], &str)] = &[\n")
        for a, b, prod, sq, inv, fr, pw in rows:
            inv_t = inv if inv is not None else (0, 0, 0)
            fh.write(f"    ({lit(a)}, {lit(b)}, {lit(prod)}, {lit(sq)}, {lit(inv_t)}, {lit(fr)}, {lit(pw)}, \"{to_bytes(a).hex()}\"),\n")
        fh.write("];\n")
    print(f"== wrote {len(rows)} vector rows to {out_path}")


if __name__ == "__main__":
    main()
