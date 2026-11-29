//! WP7 V8 (compact-v2 SPEC 12.7), secondary distribution tests on the VJS
//! AIR at V61: at one fixed challenge tuple (programmed oracle), N honest
//! proofs of one witness with fresh randomness against N outputs of S_v2^ROM.
//! Collisions per coordinate, a one-sample chi-square on the top byte per
//! value category, and a two-sample Kolmogorov-Smirnov honest against S_v2.
//! Negative control: the same prover with every felt draw zero (mask rows, R
//! and the chunk randomizers all zero) must fail the collision and the
//! chi-square tests. These tests cannot see an algebraic identity (V6 does).
#![cfg(feature = "prover")]
mod common;
mod zk;

use common::*;
use p01_compact_v2::prover::Csprng;
use p01_compact_v2::test_air::HashDrbg;
use p01_compact_v2::Felt;
use zk::*;

const N: usize = 6;
/// chi-square, 255 degrees of freedom: 400 is above the 1 - 10^-8 quantile.
const CHI2_MAX: f64 = 400.0;
/// Kolmogorov-Smirnov coefficient at alpha = 10^-4: sqrt(-ln(alpha / 2) / 2).
const KS_C: f64 = 2.23;
const CATS: [&str; 6] = ["trace", "mask R", "chunks", "OOD", "FRI siblings", "final poly"];

struct ZeroFelts(HashDrbg);
impl Csprng for ZeroFelts {
    fn fill_felts(&mut self, out: &mut [Felt]) {
        let mut sink = vec![Felt::ZERO; out.len()];
        self.0.fill_felts(&mut sink);
        out.iter_mut().for_each(|f| *f = Felt::ZERO);
    }
    fn fill_bytes(&mut self, out: &mut [u8]) {
        self.0.fill_bytes(out)
    }
}

fn world(kind: u8) -> Vec<Vec<(u8, Felt)>> {
    let sc = payment();
    std::thread::scope(|s| {
        let hs: Vec<_> = (0..N)
            .map(|i| {
                s.spawn(move || {
                    oracle::set(Some(program("v8", None, 3)));
                    let tag = format!("v8-{kind}-{i}");
                    let proof = match kind {
                        0 => prove_h::<Prog>(&honest(&sc), &mut rng(&tag)),
                        1 => sim::simulate(&sc.p, &mut HashDrbg::new(seed(&tag)), true),
                        _ => prove_h::<Prog>(&honest(&sc), &mut ZeroFelts(rng(&tag))),
                    };
                    values(&proof)
                })
            })
            .collect();
        hs.into_iter().map(|h| h.join().unwrap()).collect()
    })
}

fn collisions(w: &[Vec<(u8, Felt)>]) -> usize {
    (0..w[0].len())
        .filter(|&k| {
            let mut v: Vec<u64> = w.iter().map(|p| p[k].1.as_u64()).collect();
            v.sort_unstable();
            v.windows(2).any(|x| x[0] == x[1])
        })
        .count()
}

fn chi2_top_byte(v: &[u64]) -> f64 {
    let mut bins = [0f64; 256];
    v.iter().for_each(|x| bins[(x >> 56) as usize] += 1.0);
    let e = v.len() as f64 / 256.0;
    bins.iter().map(|o| (o - e) * (o - e) / e).sum()
}

fn ks(a: &mut [u64], b: &mut [u64]) -> (f64, f64) {
    a.sort_unstable();
    b.sort_unstable();
    let (n, m) = (a.len() as f64, b.len() as f64);
    let (mut i, mut j, mut d) = (0usize, 0usize, 0f64);
    while i < a.len() && j < b.len() {
        let x = a[i].min(b[j]);
        while i < a.len() && a[i] == x {
            i += 1;
        }
        while j < b.len() && b[j] == x {
            j += 1;
        }
        d = d.max((i as f64 / n - j as f64 / m).abs());
    }
    (d, KS_C * ((n + m) / (n * m)).sqrt())
}

fn cat(w: &[Vec<(u8, Felt)>], c: u8) -> Vec<u64> {
    w.iter().flat_map(|p| p.iter().filter(|v| v.0 == c).map(|v| v.1.as_u64())).collect()
}

#[test]
fn v8_honest_and_simulated_views_pass_the_distribution_tests_and_zero_masks_fail_them() {
    let (h, s, z) = (world(0), world(1), world(2));
    assert_eq!(h[0].len(), s[0].len(), "the same coordinates in both worlds");
    let (ch, cs, cz) = (collisions(&h), collisions(&s), collisions(&z));
    println!("V8 coordinates {} x {N} proofs; collisions honest {ch}, S_v2 {cs}, zero masks {cz}", h[0].len());
    assert_eq!((ch, cs), (0, 0));
    assert!(cz > 0, "negative control: zero masks must collide");
    let mut zero_fail = false;
    for (c, name) in CATS.iter().enumerate() {
        let (mut a, mut b, zc) = (cat(&h, c as u8), cat(&s, c as u8), cat(&z, c as u8));
        let (xh, xs, xz) = (chi2_top_byte(&a), chi2_top_byte(&b), chi2_top_byte(&zc));
        let (d, crit) = ks(&mut a, &mut b);
        println!("V8 {name}: n {} chi2 honest {xh:.1} S_v2 {xs:.1} zero-mask {xz:.1}; KS D {d:.4} < {crit:.4}", a.len());
        assert!(xh < CHI2_MAX && xs < CHI2_MAX, "{name}: chi-square");
        assert!(d < crit, "{name}: Kolmogorov-Smirnov honest against S_v2");
        zero_fail |= xz >= CHI2_MAX;
    }
    assert!(zero_fail, "negative control: zero masks must fail a chi-square");
}
