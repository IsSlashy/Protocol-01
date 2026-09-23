#!/usr/bin/env python3
"""Independent Python reference for p01-poseidon2 (WP2, protocol v2).

Written from the specification, NOT from the Rust crate:
  * Poseidon2 paper: Grassi, Khovratovich, Schofnegger, "Poseidon2: A Faster
    Version of the Poseidon Hash Function", AFRICACRYPT 2023, eprint 2023/323.
  * Horizen Labs generator `poseidon2_rust_params.sage`
    https://github.com/HorizenLabs/poseidon2/blob/055bde3f4782731ba5f5ce5888a440a94327eaf3/poseidon2_rust_params.sage
    (Grain LFSR, round numbers, round constants, internal diagonal search).
    Sage is not installed on this machine, so the generator is ported to plain
    Python below, line for line, including its quirks (see comments).
  * The p01 sponge / digest / tree specification in ../SPEC.md (written before the code,
    implemented twice: here and in src/).

Subcommands:
  python p2_ref.py rounds            round numbers from the HL formulas (8, 22)
  python p2_ref.py constants         regenerate RC + internal diagonal, compare to HL file text
  python p2_ref.py kat               HL known-answer test (input 0..11)
  python p2_ref.py matrix            paper's linear-layer conditions (MDS M4, invertibility,
                                     minpoly condition for M_I^k, k=1..24; HL algorithms 1-3)
  python p2_ref.py vectors OUT N     write N random cases + fixed cases for the Rust test
  python p2_ref.py emit-constants    print constants as Rust source (the crate's constants.rs)
No third-party packages. Deterministic randomness (SHA-256 counter mode) for the vectors.
"""
import hashlib
import math
import sys

P = 2**64 - 2**32 + 1
T = 12
ALPHA = 7

# ---------------------------------------------------------------------------
# Grain LFSR, ported from poseidon2_rust_params.sage (HL, pinned commit above)
# ---------------------------------------------------------------------------

class Grain:
    def __init__(self, field, sbox, field_size, num_cells, r_f, r_p):
        bits = (bin(field)[2:].zfill(2) + bin(sbox)[2:].zfill(4)
                + bin(field_size)[2:].zfill(12) + bin(num_cells)[2:].zfill(12)
                + bin(r_f)[2:].zfill(10) + bin(r_p)[2:].zfill(10) + "1" * 30)
        assert len(bits) == 80
        self.s = [int(b) for b in bits]
        for _ in range(160):
            self._step()

    def _step(self):
        s = self.s
        nb = s[62] ^ s[51] ^ s[38] ^ s[23] ^ s[13] ^ s[0]
        s.pop(0)
        s.append(nb)
        return nb

    def bit(self):
        # Exactly the Sage generator body (self-shrinking): one step; while it is 0,
        # two more steps; then one more step, which is the output bit.
        nb = self._step()
        while nb == 0:
            nb = self._step()
            nb = self._step()
        return self._step()

    def bits(self, n):
        v = 0
        for _ in range(n):  # MSB to LSB ("random_bits.reverse()" is commented out in Sage)
            v = (v << 1) | self.bit()
        return v


# ---------------------------------------------------------------------------
# Round numbers: port of sat_inequiv_alpha / find_FD_round_numbers (HL Sage)
# ---------------------------------------------------------------------------

def sat_inequiv_alpha(p, t, R_F, R_P, alpha, M, field_size):
    log = math.log
    R_F_1 = 6 if M <= ((math.floor(log(p, 2) - ((alpha - 1) / 2.0))) * (t + 1)) else 10  # statistical
    R_F_2 = 1 + math.ceil(log(2, alpha) * min(M, field_size)) + math.ceil(log(t, alpha)) - R_P  # interpolation
    R_F_3 = (log(2, alpha) * min(M, log(p, 2))) - R_P  # Groebner 1
    R_F_4 = t - 1 + log(2, alpha) * min(M / float(t + 1), log(p, 2) / float(2)) - R_P  # Groebner 2
    R_F_5 = (t - 2 + (M / float(2 * log(alpha, 2))) - R_P) / float(t - 1)  # Groebner 3
    R_F_max = max(math.ceil(R_F_1), math.ceil(R_F_2), math.ceil(R_F_3), math.ceil(R_F_4), math.ceil(R_F_5))
    # Addition due to eprint 2023/537 (Ashur, Buschman, Mahzoun)
    r_temp = math.floor(t / 3.0)
    over = (R_F - 1) * t + R_P + r_temp + r_temp * (R_F / 2.0) + R_P + alpha
    under = r_temp * (R_F / 2.0) + R_P + alpha
    assert over == int(over) and under == int(under)
    binom_log = math.log2(math.comb(int(over), int(under)))
    cost_gb4 = math.ceil(2 * binom_log)
    return (R_F >= R_F_max) and (cost_gb4 >= M), dict(R_F_1=R_F_1, R_F_2=R_F_2, R_F_3=R_F_3, R_F_4=R_F_4,
                                                     R_F_5=R_F_5, R_F_max=R_F_max, cost_gb4=cost_gb4)


def find_fd_round_numbers(p, t, alpha, M, security_margin, field_size):
    # Faithful to the Sage loop, including the mutation of the outer loop variable
    # R_P_t inside the inner loop when a margin is applied.
    R_P = 0
    R_F = 0
    min_cost = float("inf")
    max_cost_rf = 0
    for R_P_t in range(1, 500):
        for R_F_t in range(4, 100):
            if R_F_t % 2 == 0:
                if sat_inequiv_alpha(p, t, R_F_t, R_P_t, alpha, M, field_size)[0]:
                    if security_margin:
                        R_F_t += 2
                        R_P_t = int(math.ceil(float(R_P_t) * 1.075))
                    cost = t * R_F_t + R_P_t
                    if (cost < min_cost) or ((cost == min_cost) and (R_F_t < max_cost_rf)):
                        R_P = math.ceil(R_P_t)
                        R_F = math.ceil(R_F_t)
                        min_cost = cost
                        max_cost_rf = R_F
    return int(R_F), int(R_P)


# ---------------------------------------------------------------------------
# GF(p) linear algebra and polynomials (independent of the Rust crate)
# ---------------------------------------------------------------------------

def inv(a):
    a %= P
    assert a != 0
    return pow(a, P - 2, P)


def mat_mul(A, B):
    n, m, k = len(A), len(B), len(B[0])
    return [[sum(A[i][l] * B[l][j] for l in range(m)) % P for j in range(k)] for i in range(n)]


def mat_vec(A, v):
    return [sum(A[i][j] * v[j] for j in range(len(v))) % P for i in range(len(A))]


def identity(n):
    return [[1 if i == j else 0 for j in range(n)] for i in range(n)]


def rank(rows):
    rows = [list(r) for r in rows]
    if not rows:
        return 0
    ncol = len(rows[0])
    rk = 0
    for c in range(ncol):
        piv = next((i for i in range(rk, len(rows)) if rows[i][c] % P), None)
        if piv is None:
            continue
        rows[rk], rows[piv] = rows[piv], rows[rk]
        iv = inv(rows[rk][c])
        rows[rk] = [x * iv % P for x in rows[rk]]
        for i in range(len(rows)):
            if i != rk and rows[i][c]:
                f = rows[i][c]
                rows[i] = [(x - f * y) % P for x, y in zip(rows[i], rows[rk])]
        rk += 1
    return rk


def det(A):
    A = [list(r) for r in A]
    n = len(A)
    d = 1
    for c in range(n):
        piv = next((i for i in range(c, n) if A[i][c] % P), None)
        if piv is None:
            return 0
        if piv != c:
            A[c], A[piv] = A[piv], A[c]
            d = -d
        d = d * A[c][c] % P
        iv = inv(A[c][c])
        for i in range(c + 1, n):
            if A[i][c]:
                f = A[i][c] * iv % P
                A[i] = [(x - f * y) % P for x, y in zip(A[i], A[c])]
    return d % P


def kernel(rows, ncol):
    """Basis of the right kernel {x : rows * x = 0}."""
    R = [list(r) for r in rows]
    pivots = []
    rk = 0
    for c in range(ncol):
        piv = next((i for i in range(rk, len(R)) if R[i][c] % P), None)
        if piv is None:
            continue
        R[rk], R[piv] = R[piv], R[rk]
        iv = inv(R[rk][c])
        R[rk] = [x * iv % P for x in R[rk]]
        for i in range(len(R)):
            if i != rk and R[i][c]:
                f = R[i][c]
                R[i] = [(x - f * y) % P for x, y in zip(R[i], R[rk])]
        pivots.append(c)
        rk += 1
    free = [c for c in range(ncol) if c not in pivots]
    basis = []
    for fc in free:
        v = [0] * ncol
        v[fc] = 1
        for r, pc in enumerate(pivots):
            v[pc] = (-R[r][fc]) % P
        basis.append(v)
    return basis


def charpoly(A):
    """Faddeev-LeVerrier; returns coefficients low->high, monic of degree n."""
    n = len(A)
    c = [0] * (n + 1)
    c[n] = 1
    Mk = [[0] * n for _ in range(n)]
    for k in range(1, n + 1):
        AM = mat_mul(A, Mk)
        Mk = [[(AM[i][j] + (c[n - k + 1] if i == j else 0)) % P for j in range(n)] for i in range(n)]
        AMk = mat_mul(A, Mk)
        tr = sum(AMk[i][i] for i in range(n)) % P
        c[n - k] = (-tr * inv(k)) % P
    return c


def poly_trim(a):
    while len(a) > 1 and a[-1] == 0:
        a.pop()
    return a


def poly_mod(a, f):
    a = [x % P for x in a]
    df = len(f) - 1
    ilc = inv(f[-1])
    while len(a) - 1 >= df and any(a):
        if a[-1] == 0:
            a.pop()
            continue
        coef = a[-1] * ilc % P
        shift = len(a) - 1 - df
        for i in range(df + 1):
            a[shift + i] = (a[shift + i] - coef * f[i]) % P
        a.pop()
    return poly_trim(a) if a else [0]


def poly_mulmod(a, b, f):
    r = [0] * (len(a) + len(b) - 1)
    for i, x in enumerate(a):
        if x:
            for j, y in enumerate(b):
                r[i + j] = (r[i + j] + x * y) % P
    return poly_mod(r, f)


def poly_powmod(base, e, f):
    r = [1]
    b = poly_mod(base, f)
    while e:
        if e & 1:
            r = poly_mulmod(r, b, f)
        b = poly_mulmod(b, b, f)
        e >>= 1
    return r


def poly_sub(a, b):
    n = max(len(a), len(b))
    return poly_trim([((a[i] if i < len(a) else 0) - (b[i] if i < len(b) else 0)) % P for i in range(n)])


def poly_gcd(a, b):
    a, b = poly_trim(list(a)), poly_trim(list(b))
    while b != [0]:
        a, b = b, poly_mod(a, b)
    return a


def is_irreducible(f):
    """Rabin's test over GF(p) for a monic f of degree n."""
    n = len(f) - 1
    x = [0, 1]
    # x^(p^k) mod f, iteratively
    frob = [x]
    cur = x
    for _ in range(n):
        cur = poly_powmod(cur, P, f)
        frob.append(cur)
    if poly_sub(frob[n], x) != [0]:
        return False
    primes = [q for q in range(2, n + 1) if n % q == 0 and all(q % r for r in range(2, q))]
    for q in primes:
        g = poly_gcd(f, poly_sub(frob[n // q], x))
        if len(g) - 1 != 0:
            return False
    return True


def has_root(f):
    g = poly_gcd(f, poly_sub(poly_powmod([0, 1], P, f), [0, 1]))
    return len(g) - 1 > 0


# ---------------------------------------------------------------------------
# Constants (regenerated from the generator) and the HL file (for comparison)
# ---------------------------------------------------------------------------

M4 = [[5, 7, 1, 3], [4, 6, 1, 1], [1, 3, 5, 7], [1, 1, 4, 6]]


def m_external():
    M = [[0] * T for _ in range(T)]
    for bi in range(T // 4):
        for bj in range(T // 4):
            f = 2 if bi == bj else 1
            for i in range(4):
                for j in range(4):
                    M[4 * bi + i][4 * bj + j] = f * M4[i][j] % P
    return M


def m_internal(diag):
    return [[(diag[i] if i == j else 1) % P for j in range(T)] for i in range(T)]


def minpoly_condition(M, t):
    """HL check_minpoly_condition: for k = 1..2t, minpoly(M^k) has degree t and is irreducible.
    For a t x t matrix this is equivalent to charpoly(M^k) irreducible (minpoly | charpoly)."""
    Mk = M
    for k in range(1, 2 * t + 1):
        if not is_irreducible(charpoly(Mk)):
            return False, k
        Mk = mat_mul(M, Mk)
    return True, None


def generate(r_f=8, r_p=22, verbose=False):
    g = Grain(1, 0, 64, T, r_f, r_p)
    rc = []
    num = r_f * T + r_p
    for i in range(num):
        v = g.bits(64)
        rejected = 0
        while v >= P:
            v = g.bits(64)
            rejected += 1
        if rejected and verbose:
            print(f"  [grain] constant #{i}: {rejected} draw(s) >= p rejected")
        rc.append(v)
        if (r_f // 2) * T <= i < (r_f // 2) * T + r_p:
            rc.extend([0] * (T - 1))
    rows = [rc[i:i + T] for i in range(0, len(rc), T)]
    tries = 0
    while True:
        tries += 1
        diag = [g.bits(64) % P for _ in range(T)]  # F(grain_random_bits(n)): reduced, no rejection
        ok, bad_k = minpoly_condition(m_internal(diag), T)
        if verbose:
            print(f"  [grain] internal diagonal draw #{tries}: minpoly condition "
                  f"{'holds' if ok else f'fails at k={bad_k}'}")
        if ok:
            break
    diag_m_1 = [(d - 1) % P for d in diag]
    return rows, diag_m_1, tries


def parse_hl_file(path):
    import re
    txt = open(path, encoding="utf-8").read()

    def block(name):
        i = txt.index(f"pub static ref {name}:")
        j = txt.index("];", i)
        # nested vec! blocks end with "],\n    ];" -> take up to the outer "];"
        if "Vec<Vec<" in txt[i:i + 80]:
            j = txt.index("\n    ];", i)
        return [int(h, 16) for h in re.findall(r'from_hex\("0x([0-9a-fA-F]+)"\)', txt[i:j])]

    diag = block("MAT_DIAG12_M_1")
    rc_flat = block("RC12")
    internal = block("MAT_INTERNAL12")
    assert len(diag) == 12 and len(rc_flat) == 30 * 12 and len(internal) == 144, (len(diag), len(rc_flat), len(internal))
    return [rc_flat[i:i + 12] for i in range(0, 360, 12)], diag, internal


# ---------------------------------------------------------------------------
# The permutation (written from the paper: M_E, then 4 full, 22 partial, 4 full)
# ---------------------------------------------------------------------------

def sbox(x):
    return pow(x, ALPHA, P)


def perm(state, rows, diag_m_1, r_f=8, r_p=22):
    ME = m_external()
    s = mat_vec(ME, [x % P for x in state])
    r = 0
    for _ in range(r_f // 2):
        s = [sbox((x + c) % P) for x, c in zip(s, rows[r])]
        s = mat_vec(ME, s)
        r += 1
    for _ in range(r_p):
        s[0] = sbox((s[0] + rows[r][0]) % P)
        assert all(c == 0 for c in rows[r][1:])
        tot = sum(s) % P
        s = [(x * d + tot) % P for x, d in zip(s, diag_m_1)]  # (J + diag(mu - 1)) x
        r += 1
    for _ in range(r_f // 2):
        s = [sbox((x + c) % P) for x, c in zip(s, rows[r])]
        s = mat_vec(ME, s)
        r += 1
    assert r == len(rows)
    return s


# ---------------------------------------------------------------------------
# p01 v2 sponge / digest / tree (SPEC.md), implemented independently here
# ---------------------------------------------------------------------------

DOMAIN_TAG = int.from_bytes(b"p01v2-P2", "little") % P  # the crate asserts this is < p (no reduction)
MODE_FIXED = 0
MODE_SPONGE = 1
D_NULLIFIER = 1
D_MERKLE_NODE = 2
D_POOL_TAG = 3
D_GENERIC = 4
RATE = 8
DEPTH = 22


class Hasher:
    def __init__(self, rows, diag):
        self.rows, self.diag = rows, diag

    def p(self, s):
        return perm(s, self.rows, self.diag)

    @staticmethod
    def iv(domain, length, mode):
        return [DOMAIN_TAG, domain, length, mode]

    def fixed(self, cap, a, b):
        s = list(a) + list(b) + list(cap)
        return self.p(s)[:4]

    def sponge(self, domain, msg):
        assert all(0 <= m < P for m in msg)
        padded = list(msg) + [1]
        while len(padded) % RATE:
            padded.append(0)
        s = [0] * RATE + self.iv(domain, len(msg), MODE_SPONGE)
        for k in range(0, len(padded), RATE):
            for i in range(RATE):
                s[i] = (s[i] + padded[k + i]) % P
            s = self.p(s)
        return s[:4]

    def nullifier(self, secret, rho):
        return self.fixed(self.iv(D_NULLIFIER, 8, MODE_FIXED), secret, rho)

    def node(self, left, right):
        return self.fixed(self.iv(D_MERKLE_NODE, 8, MODE_FIXED), left, right)

    def commitment(self, pool_tag, n, r):
        return self.fixed(pool_tag, n, r)

    def pool_tag(self, pubkey32):
        limbs = [int.from_bytes(pubkey32[4 * i:4 * i + 4], "little") for i in range(8)]
        return self.sponge(D_POOL_TAG, limbs)

    def zeros(self):
        z = [[0, 0, 0, 0]]
        for _ in range(DEPTH):
            z.append(self.node(z[-1], z[-1]))
        return z


# ---------------------------------------------------------------------------

def h(x):
    return f"{x:016x}"


def load_default():
    rows, diag, tries = generate()
    return rows, diag


def cmd_rounds():
    field_size = 64
    print(f"p = {P}, t = {T}, alpha = {ALPHA} (smallest alpha >= 3 with gcd(alpha, p-1) = 1: "
          f"{next(a for a in range(3, 100) if math.gcd(a, P - 1) == 1)})")
    for M in (128, 100, 80):
        rf, rp = find_fd_round_numbers(P, T, ALPHA, M, True, field_size)
        rf0, rp0 = find_fd_round_numbers(P, T, ALPHA, M, False, field_size)
        print(f"M = {M}: with the generator's margin (R_F+2, R_P*1.075): R_F = {rf}, R_P = {rp};"
              f" without margin: R_F = {rf0}, R_P = {rp0}")
    print("Per-inequality detail at (R_F, R_P) = (8, 22), M = 128:")
    ok, d = sat_inequiv_alpha(P, T, 8, 22, ALPHA, 128, field_size)
    print(f"  satisfied = {ok}; {d}")
    print("Smallest R_P (R_F fixed) that satisfies the generator's inequalities, M = 128:")
    for rf in (4, 6, 8):
        rp_min = next((rp for rp in range(0, 200) if sat_inequiv_alpha(P, T, rf, rp, ALPHA, 128, field_size)[0]), None)
        print(f"  R_F = {rf}: R_P_min = {rp_min}")


def cmd_constants(hl_path):
    rows, diag, tries = generate(verbose=True)
    hl_rows, hl_diag, hl_internal = parse_hl_file(hl_path)
    print(f"regenerated: {len(rows)} round-constant rows, internal diagonal accepted at draw #{tries}")
    ok_rc = rows == hl_rows
    ok_diag = diag == hl_diag
    ok_int = all(hl_internal[i * 12 + j] == ((diag[i] + 1) % P if i == j else 1) for i in range(12) for j in range(12))
    print(f"RC12 (30 x 12) equal to HL file: {ok_rc}")
    print(f"MAT_DIAG12_M_1 equal to HL file: {ok_diag}")
    print(f"MAT_INTERNAL12 == J - I + diag(mu), mu = diag_m_1 + 1: {ok_int}")
    sha = hashlib.sha256(repr((rows, diag)).encode()).hexdigest()
    print(f"sha256(repr(rows, diag)) = {sha}")
    # R_P = 23 instance, for the memo's alternative (different Grain seed -> all constants change)
    rows23, diag23, tries23 = generate(8, 23)
    print(f"R_P = 23 alternative: RC[0][0] = {h(rows23[0][0])}, diag draw #{tries23}, diag[0]-1 = {h(diag23[0])}")
    return ok_rc and ok_diag and ok_int


def cmd_kat():
    rows, diag = load_default()
    out = perm(list(range(12)), rows, diag)
    exp = [0x01eaef96bdf1c0c1, 0x1f0d2cc525b2540c, 0x6282c1dfe1e0358d, 0xe780d721f698e1e6,
           0x280c0b6f753d833b, 0x1b942dd5023156ab, 0x43f0df3fcccb8398, 0xe8e8190585489025,
           0x56bdbf72f77ada22, 0x7911c32bf9dcd705, 0xec467926508fbe67, 0x6a50450ddf85a6ed]
    print("perm(0..11) =", [h(x) for x in out])
    print("HL KAT match:", out == exp)
    return out == exp


def cmd_matrix():
    rows, diag = load_default()
    allok = True
    # M4 is MDS: every square submatrix is nonsingular
    from itertools import combinations
    n_sub, bad = 0, 0
    for k in range(1, 5):
        for R in combinations(range(4), k):
            for C in combinations(range(4), k):
                n_sub += 1
                if det([[M4[r][c] for c in C] for r in R]) == 0:
                    bad += 1
    print(f"M4 MDS: {n_sub} square submatrices, {bad} singular -> {'MDS' if bad == 0 else 'NOT MDS'}")
    allok &= bad == 0
    ME = m_external()
    dME = det(ME)
    print(f"det(M_E) = {dME} ({'invertible' if dME else 'SINGULAR'})")
    allok &= dME != 0
    MI = m_internal([(d + 1) % P for d in diag])
    dMI = det(MI)
    print(f"det(M_I) = {h(dMI)} ({'invertible' if dMI else 'SINGULAR'})")
    allok &= dMI != 0
    ok, bad_k = minpoly_condition(MI, T)
    print(f"minpoly condition (charpoly(M_I^k) irreducible of degree 12, k = 1..24): {ok}")
    allok &= ok
    # HL algorithm_2 / algorithm_3 (s = 1): Krylov space of e0 under M^r reaches dimension t, r = 1..4t
    Mr = MI
    alg23 = True
    for r in range(1, 4 * T + 1):
        v = [1] + [0] * (T - 1)
        kry = [v]
        for _ in range(T - 1):
            v = mat_vec(Mr, v)
            kry.append(v)
        if rank(kry) != T:
            alg23 = False
            print(f"  Krylov(e0, M_I^{r}) rank < {T}")
        Mr = mat_mul(MI, Mr)
    print(f"HL algorithm 2/3 (Krylov space of e0 under M_I^r full, r = 1..48): {alg23}")
    allok &= alg23
    # HL algorithm_1 (s = 1, r = t - 1 = 11)
    alg1 = True
    powers = [identity(T)]
    for _ in range(T + 1):
        powers.append(mat_mul(MI, powers[-1]))
    for i in range(1, T):
        Mi = powers[i]
        if all(Mi[a][b] == (Mi[0][0] if a == b else 0) for a in range(T) for b in range(T)):
            alg1 = False
            print(f"  M_I^{i} is scalar")
        f = charpoly(Mi)
        if has_root(f):
            alg1 = False  # would need the eigenspace intersection; flag instead of guessing
            print(f"  M_I^{i} has an eigenvalue in F_p (manual eigenspace check needed)")
        if i == 1:
            S = [[1 if c == j else 0 for c in range(T)] for j in range(1, T)]
        else:
            rows_ = [powers[k][0][1:] for k in range(1, i)]
            S = [[0] + v for v in kernel(rows_, T - 1)]
        for j in range(1, i + 1):
            if not S:
                continue
            MS = [mat_vec(powers[j], v) for v in S]
            if rank(S) == rank(MS) == rank(S + MS):
                alg1 = False
                print(f"  invariant subspace S_{i} under M_I^{j}")
    print(f"HL algorithm 1 (no invariant subspace trail, i = 1..11): {alg1}")
    allok &= alg1
    print("ALL LINEAR-LAYER CONDITIONS:", "PASS" if allok else "FAIL")
    return allok


def drbg(seed):
    ctr = 0
    while True:
        blk = hashlib.sha256(seed + ctr.to_bytes(8, "little")).digest()
        ctr += 1
        for i in range(0, 32, 8):
            yield int.from_bytes(blk[i:i + 8], "little")


def cmd_vectors(out_path, n):
    rows, diag = load_default()
    H = Hasher(rows, diag)
    rnd = drbg(b"p01-v2-wp2-python-vectors")

    def felt():
        while True:
            v = next(rnd)
            if v < P:
                return v

    lines = ["# p01-poseidon2 vectors from reference/p2_ref.py (independent Python). One case per line.",
             f"# domain_tag {h(DOMAIN_TAG)}"]
    edge = [0, 1, 2, P - 1, P - 2, 2**32, 2**32 - 1, 2**63, P - 2**32]
    fixed_states = [list(range(12)), [0] * 12, [P - 1] * 12, [edge[i % len(edge)] for i in range(12)]]
    for st in fixed_states:
        lines.append("perm " + " ".join(map(h, st)) + " -> " + " ".join(map(h, H.p(st))))
    for _ in range(n):
        st = [felt() for _ in range(12)]
        lines.append("perm " + " ".join(map(h, st)) + " -> " + " ".join(map(h, H.p(st))))
    for ln in list(range(0, 18)) + [23, 24, 25]:
        for dom in (D_GENERIC, D_POOL_TAG, 1000):
            msg = [felt() for _ in range(ln)]
            lines.append(f"sponge {dom} {ln} " + " ".join(map(h, msg)) + " -> " + " ".join(map(h, H.sponge(dom, msg))))
    for _ in range(64):
        a = [felt() for _ in range(4)]
        b = [felt() for _ in range(4)]
        c = [felt() for _ in range(4)]
        lines.append("node " + " ".join(map(h, a + b)) + " -> " + " ".join(map(h, H.node(a, b))))
        lines.append("nullifier " + " ".join(map(h, a + b)) + " -> " + " ".join(map(h, H.nullifier(a, b))))
        lines.append("commitment " + " ".join(map(h, c + a + b)) + " -> " + " ".join(map(h, H.commitment(c, a, b))))
    for k in range(8):
        pk = hashlib.sha256(b"pool-key-%d" % k).digest()
        lines.append("pool_tag " + pk.hex() + " -> " + " ".join(map(h, H.pool_tag(pk))))
    for i, z in enumerate(H.zeros()):
        lines.append(f"zeros {i} -> " + " ".join(map(h, z)))
    # round 3: commitments through a real pool tag (the Rust commitment() takes a PoolTag, which
    # only pool_tag() builds). Drawn after every other case, so the earlier lines are unchanged.
    for k in range(8):
        pk = hashlib.sha256(b"pool-commit-%d" % k).digest()
        a = [felt() for _ in range(4)]
        b = [felt() for _ in range(4)]
        lines.append("commitment_pool " + pk.hex() + " " + " ".join(map(h, a + b)) + " -> "
                     + " ".join(map(h, H.commitment(H.pool_tag(pk), a, b))))
    with open(out_path, "w", newline="\n") as f:
        f.write("\n".join(lines) + "\n")
    print(f"wrote {len(lines)} lines ({n} random permutation cases) to {out_path}")
    print(f"sha256 = {hashlib.sha256(open(out_path, 'rb').read()).hexdigest()}")


def cmd_emit_constants():
    rows, diag = load_default()
    print(f"pub const DIAG_M_1: [u64; 12] = [{', '.join('0x' + h(x) for x in diag)}];")
    for name, sl in (("EXT_INIT", rows[:4]), ("EXT_FINAL", rows[26:])):
        print(f"pub const {name}: [[u64; 12]; 4] = [")
        for r in sl:
            print("    [" + ", ".join("0x" + h(x) for x in r) + "],")
        print("];")
    print(f"pub const INTERNAL: [u64; 22] = [{', '.join('0x' + h(r[0]) for r in rows[4:26])}];")


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "all"
    if cmd == "rounds":
        cmd_rounds()
    elif cmd == "constants":
        sys.exit(0 if cmd_constants(sys.argv[2]) else 1)
    elif cmd == "kat":
        sys.exit(0 if cmd_kat() else 1)
    elif cmd == "matrix":
        sys.exit(0 if cmd_matrix() else 1)
    elif cmd == "vectors":
        cmd_vectors(sys.argv[2], int(sys.argv[3]))
    elif cmd == "emit-constants":
        cmd_emit_constants()
    else:
        print(__doc__)
