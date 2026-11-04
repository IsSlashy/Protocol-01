//! WP5: the calculator on the VJS AIR as built (v2/vjs): w_c = 61 constrained
//! columns, k = 8 quotient chunks (composition degree at most 28,736, below
//! the bound 32,089), and C = 105 constraints combined (`p01_vjs::constraints::
//! NUM_CONSTRAINTS`); the shape draws 256 coefficients, so C = 256 is printed
//! too. Profile V48 (q by the rule of founder decision D-V2) and its fallback
//! V36, both over F_p^3 and retired by lane ext4; then profile V61 (F_p^4,
//! q = 61, g = 20), the shape compact-v2 implements since lane ext4. Every
//! figure truncated to two decimals, with its regime.
//!
//! cargo run --release --manifest-path tools/security-levels/Cargo.toml --example wp5_vjs
use p01_security_levels::calc::{self, Regime};
use p01_security_levels::params::{profile_v36, profile_v48, profile_v61, Sampler, StarkParams, V2_VJS_QUANTUM_TARGET};

const W_C: usize = 61;
const C_REAL: usize = 105;

fn t2(x: f64) -> String {
    format!("{:.2}", (x * 100.0).floor() / 100.0)
}

fn show(p: &StarkParams) {
    println!(
        "== {} ({}): n {}, w_c {} (trace width {}), k {}, |D0| {}, q {}, grinding {}, e {}, C {}, L {} ==",
        p.label,
        p.name,
        p.trace_length,
        p.deep_columns,
        p.trace_width,
        p.quotient_segments,
        p.lde_size,
        p.num_queries,
        p.grinding_bits,
        p.ext_degree,
        p.constraint_bound,
        p.batched_functions()
    );
    for regime in Regime::ALL {
        let r = calc::evaluate(p, regime, Sampler::Uniform);
        let m = r.m.map(|m| format!(" (m = {m})")).unwrap_or_default();
        println!(
            "  {:<52}{m:<11} IOP {:>7}  with the SHA-256 cap {:>7}  quantum line {:>6}",
            regime.title(),
            t2(r.bits),
            t2(calc::with_hash_cap(r.bits, p.merkle_hash_bits)),
            t2(calc::quantum_bits(r.bits, p.merkle_hash_bits))
        );
        if regime == Regime::JohnsonBciks20 {
            for t in &r.terms {
                println!("      {:<44} {:>7}", t.label, t2(t.bits()));
            }
        }
    }
}

fn with(p: StarkParams, c: usize) -> StarkParams {
    StarkParams { deep_columns: W_C, trace_width: W_C + 3, constraint_bound: c, ..p }
}

fn main() {
    assert_eq!(profile_v48().deep_columns, W_C, "the pinned w_c is the AIR's");
    for c in [C_REAL, 256] {
        show(&with(profile_v48(), c));
        show(&with(profile_v36(), c));
        show(&StarkParams { constraint_bound: c, ..profile_v61() });
    }
    // The query rule of D-V2 at the real w_c: the smallest q whose Johnson
    // BCIKS20 quantum line reaches 64.
    let q_line = |q: usize| {
        let p = StarkParams { num_queries: q, ..with(profile_v48(), C_REAL) };
        let r = calc::evaluate(&p, Regime::JohnsonBciks20, Sampler::Uniform);
        calc::quantum_bits(r.bits, p.merkle_hash_bits)
    };
    let smallest = (1..200).find(|&q| q_line(q) >= V2_VJS_QUANTUM_TARGET).unwrap();
    println!(
        "query rule at w_c {W_C}, C {C_REAL}: q {} gives a quantum line of {}, q {} gives {}: the rule gives q = {smallest}",
        smallest - 1,
        t2(q_line(smallest - 1)),
        smallest,
        t2(q_line(smallest))
    );
}
