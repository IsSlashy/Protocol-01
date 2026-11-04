#!/usr/bin/env python3
"""Independent reference for p01-ext4: F_p^4 = F_p[x]/(x^4 - 7), p = 2^64 - 2^32 + 1.

Written from the definitions only (polynomial arithmetic with Python integers,
no shared code with the Rust crate, no Sage). It does four things:

1. proves x^4 - 7 irreducible over F_p by computation, two ways (Euler's
   criterion with Lidl-Niederreiter Theorem 3.75, and Rabin's test), plus the
   Frobenius orbit of x and reducible controls;
2. derives the Frobenius constant gamma = 7^((p-1)/4) (x^p = gamma x) and
   compares it with the constant published in plonky2 (0xPolygonZero/plonky2,
   field/src/goldilocks_extensions.rs, `Extendable<4>`: W = 7,
   DTH_ROOT = W^((ORDER - 1)/4) = 281474976710656);
3. emits test vectors (mul, square, inverse, frobenius, exponentiation,
   serialization) as a Rust source file that the crate's tests include;
4. prints everything it checked, so the run log is the evidence.

Usage: python ext4_ref.py <out_rust_vectors_file>
"""
import hashlib
import sys

P = 2**64 - 2**32 + 1
# f(x) = x^4 - 7, i.e. x^4 = 7.
F = [P - 7, 0, 0, 0, 1]  # coefficients low -> high

PLONKY2_URL = "https://raw.githubusercontent.com/0xPolygonZero/plonky2/main/field/src/goldilocks_extensions.rs"
PLONKY2_W = 7
PLONKY2_DTH_ROOT = 281474976710656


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


def psub(a, b):
    n = max(len(a), len(b))
    return ptrim([(a[i] if i < len(a) else 0) - (b[i] if i < len(b) else 0) for i in range(n)])


# ---------------------------------------------------------------- field elements as 4-tuples
def el(t):
    return ptrim(list(t))


def tup(poly):
    poly = pmod(poly, F)
    poly = poly + [0] * (4 - len(poly))
    return tuple(poly[:4])


def emul(a, b):
    return tup(pmul(el(a), el(b)))


def epow(a, e):
    return tup(ppowmod(el(a), e, F))


def einv(a):
    # a^(p^4 - 2): valid because F_p[x]/(f) is a field of order p^4 (checked below).
    return epow(a, P**4 - 2)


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


def gcd_degree(f, k):
    """Degree of gcd(x^(p^k) - x mod f, f) for a monic polynomial f."""
    xpk = [0, 1]
    for _ in range(k):
        xpk = ppowmod(xpk, P, f)
    g = pgcd(psub(xpk, [0, 1]), f) if psub(xpk, [0, 1]) else ptrim(f)
    return len(g) - 1


def irreducibility():
    x = [0, 1]
    lines = []
    ok_0 = is_prime_64(P) and P - 1 == 2**32 * (2**32 - 1)
    lines.append(f"p prime (deterministic Miller-Rabin, 12 bases): {is_prime_64(P)}")
    # Route 1: Lidl-Niederreiter Thm 3.75 for x^4 - a: a non-square and p = 1 mod 4.
    euler = pow(7, (P - 1) // 2, P)
    ok_1 = euler == P - 1 and P % 4 == 1
    lines.append(f"7^((p-1)/2) mod p = {euler} (p - 1 means non-residue): {euler == P - 1}")
    lines.append(f"p mod 4 = {P % 4}")
    # 7 generates F_p^*: its order is p - 1 (checked on every prime factor of p - 1).
    factors = [2, 3, 5, 17, 257, 65537]
    prod = 1
    rest = P - 1
    for q in factors:
        while rest % q == 0:
            rest //= q
            prod *= q
    assert rest == 1, "factorisation of p - 1 incomplete"
    gen = all(pow(7, (P - 1) // q, P) != 1 for q in factors)
    lines.append(f"p - 1 = 2^32 * 3 * 5 * 17 * 257 * 65537; 7 generates F_p^*: {gen}")
    # Route 2: Rabin for n = 4: f | x^(p^4) - x and gcd(x^(p^2) - x, f) = 1.
    xp = ppowmod(x, P, F)
    xp2 = ppowmod(xp, P, F)
    xp3 = ppowmod(xp2, P, F)
    xp4 = ppowmod(xp3, P, F)
    g1 = pgcd(psub(xp, x), F)
    g2 = pgcd(psub(xp2, x), F)
    lines.append(f"x^p mod f = {xp}")
    lines.append(f"gcd(x^p - x, f) = {g1}  (degree {len(g1) - 1})")
    lines.append(f"gcd(x^(p^2) - x, f) = {g2}  (degree {len(g2) - 1})")
    lines.append(f"x^(p^4) mod f = {xp4}")
    ok_2 = g2 == [1] and xp4 == [0, 1]
    # Supplement: orbit of x under Frobenius has length exactly 4.
    orbit = [xp, xp2, xp3, xp4]
    orbit_len = next((i + 1 for i, y in enumerate(orbit) if y == [0, 1]), 0)
    lines.append(f"Frobenius orbit of x: length {orbit_len}")
    ok_3 = orbit_len == 4
    # Controls: the same gcd code on reducible quartics.
    controls = [
        ("x^4 - 1 (splits: 4 roots)", [P - 1, 0, 0, 0, 1], 4, 4),
        ("x^4 - 2 (2 is a 4th power mod p: 4 roots)", [P - 2, 0, 0, 0, 1], 4, 4),
        ("x^4 - 49 = (x^2 - 7)(x^2 + 7), no root", [P - 49, 0, 0, 0, 1], 0, 4),
        ("x^4 - 3 (3 a square, not a 4th power), no root", [P - 3, 0, 0, 0, 1], 0, 4),
        ("(x - 1)(x - 2)(x^2 - 7)", None, 2, 4),
        ("x^4 + 7 (-7 non-square: irreducible)", [7, 0, 0, 0, 1], 0, 0),
        ("x^4 - 11 (11 non-square: irreducible)", [P - 11, 0, 0, 0, 1], 0, 0),
    ]
    ok_c = True
    for name, f, want1, want2 in controls:
        if f is None:
            f = ptrim(pmul(pmul([P - 1, 1], [P - 2, 1]), [P - 7, 0, 1]))
            lines.append(f"  control poly (x-1)(x-2)(x^2-7) = {f}")
        d1, d2 = gcd_degree(f, 1), gcd_degree(f, 2)
        good = d1 == want1 and d2 == want2
        ok_c = ok_c and good
        lines.append(f"control {name}: deg gcd(x^p - x) = {d1}, deg gcd(x^(p^2) - x) = {d2}: {'ok' if good else 'MISMATCH'}")
    return ok_0 and ok_1 and ok_2 and ok_3 and ok_c and gen, lines, xp


# ---------------------------------------------------------------- vectors
def prng_elements(n, tag):
    out = []
    i = 0
    while len(out) < n:
        h = hashlib.sha256(tag + i.to_bytes(4, "little")).digest()
        i += 1
        limbs = [int.from_bytes(h[8 * k: 8 * k + 8], "little") for k in range(4)]
        if any(l >= P for l in limbs):
            continue
        out.append(tuple(limbs))
    return out


def main():
    out_path = sys.argv[1]
    ok, lines, xp = irreducibility()
    print("== irreducibility of f(x) = x^4 - 7 over F_p, p = 2^64 - 2^32 + 1 =", P)
    for l in lines:
        print("  " + l)
    print("  IRREDUCIBLE:", ok)
    assert ok

    gamma = pow(7, (P - 1) // 4, P)
    x = (0, 1, 0, 0)
    x_p = frob(x)
    print("== Frobenius constant")
    print("  gamma = 7^((p-1)/4) =", gamma, "= 2^48:", gamma == 2**48)
    print("  gamma^2 = -1:", gamma * gamma % P == P - 1)
    print("  x^p =", x_p, "= gamma x:", x_p == (0, gamma, 0, 0))
    print("  plonky2 published W =", PLONKY2_W, ", DTH_ROOT =", PLONKY2_DTH_ROOT, "match:", PLONKY2_W == 7 and PLONKY2_DTH_ROOT == gamma)
    print("  source:", PLONKY2_URL)
    assert gamma == 2**48 and x_p == (0, gamma, 0, 0) and PLONKY2_DTH_ROOT == gamma
    x_p2 = frob(x_p)
    x_p3 = frob(x_p2)
    assert frob(x_p3) == x, "phi^4 must be the identity on x"

    for a in prng_elements(4, b"p01-ext4-order"):
        assert epow(a, P**4 - 1) == (1, 0, 0, 0)
    print("== a^(p^4 - 1) = 1 on 4 pseudo-random elements: ok")

    A = prng_elements(24, b"p01-ext4-vec-a")
    B = prng_elements(24, b"p01-ext4-vec-b")
    edges = [(0, 0, 0, 0), (1, 0, 0, 0), (0, 1, 0, 0), (0, 0, 1, 0), (0, 0, 0, 1),
             (P - 1, P - 1, P - 1, P - 1), (P - 1, 0, 0, 0), (2**32, 2**32 - 1, 2**63, P - 2**32),
             (P - 2**32, 1, P - 1, 2**32), (0, P - 1, 0, P - 1)]
    A = edges + A
    B = list(reversed(edges)) + B
    E = 0x1234_5678_9ABC_DEF0_0FED_CBA9_8765_4321_1122_3344_5566_7788_99AA_BBCC_DDEE_FF00  # 256-bit exponent
    rows = []
    for a, b in zip(A, B):
        prod = emul(a, b)
        sq = emul(a, a)
        inv = einv(a) if a != (0, 0, 0, 0) else None
        if inv is not None:
            assert emul(a, inv) == (1, 0, 0, 0)
        fr = frob(a)
        pw = epow(a, E)
        rows.append((a, b, prod, sq, inv, fr, pw))

    def lit(t):
        return "[" + ", ".join(f"0x{c:016x}" for c in t) + "]"

    with open(out_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write("// @generated by v2/ext4/reference/ext4_ref.py. Do not edit.\n")
        fh.write("// Independent Python reference (integer polynomial arithmetic mod x^4 - 7).\n\n")
        fh.write(f"pub const PY_GAMMA: u64 = 0x{gamma:016x};\n")
        fh.write(f"pub const PY_X_P: [u64; 4] = {lit(x_p)};\n")
        fh.write(f"pub const PY_X_P2: [u64; 4] = {lit(x_p2)};\n")
        fh.write(f"pub const PY_X_P3: [u64; 4] = {lit(x_p3)};\n")
        e_limbs = [(E >> (64 * i)) & (2**64 - 1) for i in range(4)]
        fh.write(f"pub const PY_EXP_LIMBS: [u64; 4] = {lit(e_limbs)};\n\n")
        fh.write("/// (a, b, a*b, a^2, a^-1 (zero row: all-zero), frobenius(a), a^E, bytes(a) hex)\n")
        fh.write("pub const PY_ROWS: &[([u64; 4], [u64; 4], [u64; 4], [u64; 4], [u64; 4], [u64; 4], [u64; 4], &str)] = &[\n")
        for a, b, prod, sq, inv, fr, pw in rows:
            inv_t = inv if inv is not None else (0, 0, 0, 0)
            fh.write(f"    ({lit(a)}, {lit(b)}, {lit(prod)}, {lit(sq)}, {lit(inv_t)}, {lit(fr)}, {lit(pw)}, \"{to_bytes(a).hex()}\"),\n")
        fh.write("];\n")
    print(f"== wrote {len(rows)} vector rows to {out_path}")


if __name__ == "__main__":
    main()
