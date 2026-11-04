//! Samplers: rejection, never `u64 % p` (audit F52); uniformity by chi-square;
//! batch coefficients all random, none fixed at 1 (audit F02).

mod common;
use common::*;
use core::num::NonZeroU64;
use p01_ext4::{Ext4, Felt, MODULUS};
use p01_transcript_v2::sampler::{self, ChunkSource};
use p01_transcript_v2::{Sha2Backend, Step, Transcript};

/// Chunks from SHA-256 in counter mode (a stand-in for the transcript stream).
struct ShaChunks {
    seed: u64,
    ctr: u64,
    buf: [u64; 4],
    k: usize,
}
impl ShaChunks {
    fn new(seed: u64) -> Self {
        ShaChunks { seed, ctr: 0, buf: [0; 4], k: 4 }
    }
}
impl ChunkSource for ShaChunks {
    fn next_chunk(&mut self) -> u64 {
        if self.k == 4 {
            let h = sha(&[b"sampler-test", &self.seed.to_le_bytes(), &self.ctr.to_le_bytes()]);
            self.ctr += 1;
            for i in 0..4 {
                self.buf[i] = u64::from_le_bytes(h[8 * i..8 * i + 8].try_into().unwrap());
            }
            self.k = 0;
        }
        self.k += 1;
        self.buf[self.k - 1]
    }
}

/// Chi-square statistic of `counts` against the uniform distribution.
fn chi2(counts: &[u64]) -> f64 {
    let n: u64 = counts.iter().sum();
    let exp = n as f64 / counts.len() as f64;
    counts.iter().map(|&c| (c as f64 - exp).powi(2) / exp).sum()
}

/// Upper critical value, Wilson-Hilferty, z = 4.26 (one-sided ~1e-5).
fn crit(df: usize) -> f64 {
    let k = df as f64;
    let z = 4.26;
    k * (1.0 - 2.0 / (9.0 * k) + z * (2.0 / (9.0 * k)).sqrt()).powi(3)
}

// ------------------------------------------------------------------ deterministic rejection

#[test]
fn felt_sampler_rejects_values_at_or_above_p() {
    // A modulo sampler would return u64::MAX % p = 2^32 - 2 from the first chunk.
    let mut s = [u64::MAX, MODULUS, MODULUS + 5, 7].into_iter();
    assert_eq!(sampler::felt(&mut s), Felt::from_canonical(7).unwrap());
    let mut s = [MODULUS - 1].into_iter();
    assert_eq!(sampler::felt(&mut s), Felt::from_canonical(MODULUS - 1).unwrap());
    // consumption: exactly the rejected chunks plus one
    let mut s = [MODULUS, 1, 2].into_iter();
    let _ = sampler::felt(&mut s);
    assert_eq!(s.next(), Some(2));
}

#[test]
fn ext_sampler_uses_four_accepted_chunks_in_order() {
    let mut s = [5u64, u64::MAX, 6, 7, MODULUS, 8, 9].into_iter();
    assert_eq!(sampler::ext(&mut s).to_u64s(), [5, 6, 7, 8]);
    assert_eq!(s.next(), Some(9));
}

#[test]
fn ood_sampler_rejects_base_field_points() {
    // (9, 0, 0, 0) and (1, 0, 0, 0) are in F_p and must be skipped
    let mut s = [9u64, 0, 0, 0, 1, 0, 0, 0, 4, 5, 6, 7].into_iter();
    assert_eq!(sampler::ext_outside_base(&mut s).to_u64s(), [4, 5, 6, 7]);
    assert_eq!(s.next(), None);
}

#[test]
fn ood_sampler_accepts_first_point_outside_base() {
    // a single nonzero x-coefficient, in each position, is enough
    let mut s = [9u64, 0, 0, 0, 1, 0, 0, 3].into_iter();
    assert_eq!(sampler::ext_outside_base(&mut s).to_u64s(), [1, 0, 0, 3]);
    let mut s = [2u64, 0, 5, 0].into_iter();
    assert_eq!(sampler::ext_outside_base(&mut s).to_u64s(), [2, 0, 5, 0]);
    let mut s = [2u64, 6, 0, 0].into_iter();
    assert_eq!(sampler::ext_outside_base(&mut s).to_u64s(), [2, 6, 0, 0]);
}

#[test]
fn index_sampler_rejects_the_biased_tail() {
    // n = 3: 2^64 mod 3 = 1, so exactly u64::MAX is rejected.
    let n = NonZeroU64::new(3).unwrap();
    let mut s = [u64::MAX, u64::MAX - 1].into_iter();
    assert_eq!(sampler::below(&mut s, n), (u64::MAX - 1) % 3);
    // n = 2^63 + 1: 2^64 mod n = 2^63 - 1; accept iff v < 2^63 + 1.
    let n = NonZeroU64::new((1u64 << 63) + 1).unwrap();
    let mut s = [1u64 << 63 | 1, (1u64 << 63) + 1, 1u64 << 63].into_iter();
    assert_eq!(sampler::below(&mut s, n), 1u64 << 63);
    // power of two: nothing is rejected
    let n = NonZeroU64::new(1 << 15).unwrap();
    let mut s = [u64::MAX].into_iter();
    assert_eq!(sampler::below(&mut s, n), (1 << 15) - 1);
    // n = 1
    let mut s = [123u64].into_iter();
    assert_eq!(sampler::below(&mut s, NonZeroU64::new(1).unwrap()), 0);
}

// ------------------------------------------------------------------ statistics

/// Bound with a 25% rejection zone, so rejection actually happens.
const B: u64 = 3 << 62;

#[test]
fn below_is_uniform_and_modulo_is_not() {
    let n_draws = 400_000;
    let buckets = 24usize;
    let width = B / buckets as u64;
    let mut good = vec![0u64; buckets];
    let mut naive = vec![0u64; buckets];
    let mut s = ShaChunks::new(1);
    let mut t = ShaChunks::new(1);
    let nb = NonZeroU64::new(B).unwrap();
    for _ in 0..n_draws {
        good[(sampler::below(&mut s, nb) / width) as usize] += 1;
        naive[((t.next_chunk() % B) / width) as usize] += 1;
    }
    let (g, nv, c) = (chi2(&good), chi2(&naive), crit(buckets - 1));
    println!("below(3*2^62): chi2 = {g:.2}, naive modulo chi2 = {nv:.2}, critical = {c:.2} (df {})", buckets - 1);
    assert!(g < c, "rejection sampler not uniform: chi2 {g} >= {c}");
    assert!(nv > c, "the test has no power: naive modulo passed with chi2 {nv}");
}

#[test]
fn small_moduli_are_uniform() {
    for (n, buckets) in [(2u64, 2usize), (3, 3), (5, 5), (7, 7), (10, 10), (1000, 40), (1 << 15, 64)] {
        let mut counts = vec![0u64; buckets];
        let mut s = ShaChunks::new(n);
        let nn = NonZeroU64::new(n).unwrap();
        for _ in 0..200_000 {
            let v = sampler::below(&mut s, nn);
            assert!(v < n);
            counts[(v * buckets as u64 / n) as usize] += 1;
        }
        let (x, c) = (chi2(&counts), crit(buckets - 1));
        println!("below({n}): chi2 = {x:.2}, critical = {c:.2} (df {})", buckets - 1);
        assert!(x < c, "n={n}: chi2 {x} >= {c}");
    }
}

#[test]
fn felt_and_ext_challenges_are_uniform() {
    // 16 buckets on the top 4 bits of each coefficient. p is 2^64 - 2^32 + 1,
    // so the top bucket is short by 2^32 - 1 elements out of 2^60: negligible.
    let draws = 60_000;
    let mut counts = [[0u64; 16]; 4];
    let mut t = Transcript::<Sha2Backend>::new(&[9u8; 32]);
    let mut out = vec![Ext4::ZERO; 100];
    for i in 0..draws / 100 {
        t.absorb(Step::TraceCommit, 0, &(i as u64).to_le_bytes());
        t.challenge_exts(Step::CompositionCoeffs, 0, &mut out);
        for e in &out {
            for (k, c) in e.to_u64s().iter().enumerate() {
                counts[k][(c >> 60) as usize] += 1;
            }
        }
    }
    for (k, row) in counts.iter().enumerate() {
        let (x, c) = (chi2(row), crit(15));
        println!("ext coefficient c{k}: chi2 = {x:.2}, critical = {c:.2} (df 15)");
        assert!(x < c);
    }
}

#[test]
fn query_positions_are_uniform() {
    let n = 1u64 << 15;
    let buckets = 64usize;
    let mut counts = vec![0u64; buckets];
    let mut t = Transcript::<Sha2Backend>::new(&[10u8; 32]);
    let mut out = vec![0u64; 1000];
    for i in 0..200u64 {
        t.absorb(Step::FriFinalPoly, 0, &i.to_le_bytes());
        t.challenge_indices(Step::QueryPositions, 0, NonZeroU64::new(n).unwrap(), &mut out);
        for &q in &out {
            assert!(q < n);
            counts[(q * buckets as u64 / n) as usize] += 1;
        }
    }
    let (x, c) = (chi2(&counts), crit(buckets - 1));
    println!("query positions over 2^15: chi2 = {x:.2}, critical = {c:.2} (df {})", buckets - 1);
    assert!(x < c);
}

// ------------------------------------------------------------------ audit F02

#[test]
fn batch_coefficients_are_all_random_none_fixed_at_one() {
    let p = params();
    for seed in 0u8..32 {
        let o = run(&fixed_inputs([seed; 32]), None).unwrap();
        for batch in [&o.comp, &o.deep] {
            for (i, c) in batch.iter().enumerate() {
                assert_ne!(*c, Ext4::ONE, "coefficient {i} fixed at 1 (audit F02)");
                assert!(!c.is_base(), "coefficient {i} lies in the base field");
            }
            // not the powers of one challenge (alpha^0 = 1 is the F02 pattern)
            assert_ne!(batch[1], batch[0] * batch[0]);
            for i in 0..batch.len() {
                for j in 0..i {
                    assert_ne!(batch[i], batch[j]);
                }
            }
        }
        assert_eq!(o.comp.len(), p.num_composition_coeffs);
        assert!(!o.z.is_base());
    }
}
