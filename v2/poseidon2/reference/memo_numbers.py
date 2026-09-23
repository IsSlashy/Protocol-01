"""Numbers for POSEIDON2-CRYPTANALYSIS.md (WP2). Every figure printed here is computed, with its model named."""
import math
from p2_ref import sat_inequiv_alpha, P
t, a = 12, 7
L7 = math.log2(7)
print("## A. Horizen Labs generator inequalities (poseidon2_rust_params.sage, incl. the eprint 2023/537 GB4 term), M = 128 target, field_size 64")
for rf in (6, 7, 8):
    for rp in range(16, 25):
        ok, d = sat_inequiv_alpha(P, t, rf, rp, a, 128, 64)
        print(f"  R_F={rf} R_P={rp}: satisfied={ok}  R_F_max={d['R_F_max']} (interp R_F_2={d['R_F_2']}, GB1={d['R_F_3']:.2f}, GB2={d['R_F_4']:.2f}, GB3={d['R_F_5']:.2f})  log2 GB4 cost (omega=2) = {d['cost_gb4']}")
print("  note: R_F = 7 is odd; the generator only searches even R_F; shown for the skip-stacking thought experiment only")
print()
print("## B. Degree growth (univariate / CICO-1 view), degree = 7^(R_F + R_P - skipped)")
for rp in (22, 23):
    for skipped in (0, 1, 2):
        e = 8 + rp - skipped
        print(f"  R_P={rp}, skipped={skipped}: degree 7^{e} = 2^{e*L7:.1f} (field size 2^64: interpolation saturates)")
print("  Graeffe paper (eprint 2025/1916, Table 3) solved Poseidon2 Goldilocks t=8 CICO-1 at degrees 7^12, 7^13, 7^15 (R_F=6, R_P=7/8/10).")
for e in (12, 13, 15):
    print(f"    7^{e} = 2^{e*L7:.1f}")
print()
print("## C. Skipping Class (eprint 2026/306) bounds for (n,t,c,d)=(64,12,4,4), read as exponents of alpha (base lost in text extraction)")
for rp in (22, 23):
    for name, ex in (("system 1: d_I <= a^(R_P+24)", rp + 24), ("system 2: d_I <= a^(R_P+49)", rp + 49)):
        dI = ex * L7
        print(f"  R_P={rp}: {name}: log2 d_I = {dI:.1f}; GB cost ~ d_I^omega: omega=2 -> 2^{2*dI:.0f}, omega=3 -> 2^{3*dI:.0f}")
print("  R_P that would bring the system-1 estimate d_I^2 down to 2^100: none (R_P + 24 >= 24 -> 2^%.0f at R_P = 0)" % (2 * 24 * L7))
print()
print("## D. Generic bounds of the 4-felt digest / 4-felt capacity (ideal permutation)")
lp = math.log2(P)
print(f"  log2 p = {lp:.6f}; output space p^4 = 2^{4*lp:.3f}")
print(f"  classical birthday collision ~ sqrt(p^4) = 2^{2*lp:.2f} evaluations; classical preimage ~ 2^{4*lp:.2f}")
print(f"  quantum (BHT) collision ~ (p^4)^(1/3) = 2^{4*lp/3:.2f} queries (needs ~ that much qRAM); quantum preimage (Grover) ~ 2^{2*lp:.2f}")
print(f"  sponge capacity c = 4 felts: generic sponge bound ~ 2^(c/2) = 2^{2*lp:.2f}")
print()
print("## E. Cost of R_P 22 -> 23 by operation count (u64 x u64 -> u128 multiplications)")
full = 8 * 12 * 4
part = lambda rp: rp * (4 + 12)
for rp in (22, 23):
    print(f"  R_P={rp}: {full} (full-round S-boxes) + {part(rp)} (partial: 4 S-box + 12 diagonal) = {full + part(rp)} multiplications")
print(f"  ratio 23/22 = {(full + part(23)) / (full + part(22)):.4f}")
