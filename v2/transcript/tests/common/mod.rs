#![allow(dead_code)]
use p01_ext4::Ext4;
use p01_transcript_v2::{Params, Sha2Backend, StarkTranscript};

pub type T = StarkTranscript<Sha2Backend>;

pub fn params() -> Params {
    Params {
        commitment_bytes: 64,
        num_composition_coeffs: 3,
        num_ood_evals: 4,
        num_deep_coeffs: 5,
        num_fri_layers: 3,
        fri_final_poly_len: 2,
        grinding_bits: 16,
        num_queries: 8,
        lde_domain_size: 1 << 15,
    }
}

pub fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

pub fn sha(parts: &[&[u8]]) -> [u8; 32] {
    use p01_transcript_v2::Sha256;
    Sha2Backend::hashv(parts)
}

/// Same fixed inputs as `reference/transcript_ref.py`.
pub fn fixed_bytes(tag: &[u8], n: usize) -> Vec<u8> {
    let mut out = Vec::new();
    let mut i: u32 = 0;
    while out.len() < n {
        out.extend_from_slice(&sha(&[tag, &i.to_le_bytes()]));
        i += 1;
    }
    out.truncate(n);
    out
}

pub fn fixed_exts(tag: &[u8], n: usize) -> Vec<Ext4> {
    let mut out = Vec::new();
    let mut i: u32 = 0;
    while out.len() < n {
        let h = sha(&[tag, &i.to_le_bytes()]);
        i += 1;
        let l = |k: usize| u64::from_le_bytes(h[8 * k..8 * k + 8].try_into().unwrap());
        if let Some(e) = Ext4::from_canonical_u64s([l(0), l(1), l(2), l(3)]) {
            out.push(e);
        }
    }
    out
}

pub fn enc(v: &[Ext4]) -> Vec<u8> {
    v.iter().flat_map(|e| e.to_bytes()).collect()
}

#[derive(Clone)]
pub struct Inputs {
    pub digest: [u8; 32],
    pub trace: Vec<u8>,
    pub quotient: Vec<u8>,
    pub ood: Vec<Ext4>,
    pub fri: Vec<Vec<u8>>,
    pub final_poly: Vec<Ext4>,
}

pub fn fixed_inputs(digest: [u8; 32]) -> Inputs {
    let p = params();
    Inputs {
        digest,
        trace: fixed_bytes(b"trace", p.commitment_bytes),
        quotient: fixed_bytes(b"quotient", p.commitment_bytes),
        ood: fixed_exts(b"ood", p.num_ood_evals),
        fri: (0..p.num_fri_layers).map(|i| {
            let mut tag = b"fri".to_vec();
            tag.extend_from_slice(&i.to_le_bytes());
            fixed_bytes(&tag, p.commitment_bytes)
        }).collect(),
        final_poly: fixed_exts(b"final", p.fri_final_poly_len),
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Outputs {
    pub comp: Vec<Ext4>,
    pub z: Ext4,
    pub deep: Vec<Ext4>,
    pub folds: Vec<Ext4>,
    pub nonce: u64,
    pub queries: Vec<u64>,
    pub final_state: [u8; 32],
}

/// Prover-side run: grinds for the nonce. With `nonce = Some(n)`, verifier-side:
/// checks n instead of grinding.
pub fn run(inp: &Inputs, nonce: Option<u64>) -> Result<Outputs, p01_transcript_v2::Error> {
    run_with(inp, nonce, params())
}

/// As `run`, with explicit parameters (the deployed grinding test).
pub fn run_with(inp: &Inputs, nonce: Option<u64>, p: Params) -> Result<Outputs, p01_transcript_v2::Error> {
    let mut t = T::new(&inp.digest, p)?;
    t.commit_trace(&inp.trace)?;
    let mut comp = vec![Ext4::ZERO; p.num_composition_coeffs];
    t.draw_composition_coeffs(&mut comp)?;
    t.commit_quotient(&inp.quotient)?;
    let z = t.draw_ood_point()?;
    t.absorb_ood_evals(&enc(&inp.ood))?;
    let mut deep = vec![Ext4::ZERO; p.num_deep_coeffs];
    t.draw_deep_coeffs(&mut deep)?;
    let mut folds = Vec::new();
    for layer in &inp.fri {
        t.commit_fri_layer(layer)?;
        folds.push(t.draw_fri_fold()?);
    }
    t.absorb_fri_final_poly(&enc(&inp.final_poly))?;
    let nonce = match nonce {
        None => t.grind()?,
        Some(n) => {
            t.verify_pow(n)?;
            n
        }
    };
    let mut queries = vec![0u64; p.num_queries];
    t.draw_query_positions(&mut queries)?;
    let final_state = t.state();
    Ok(Outputs { comp, z, deep, folds, nonce, queries, final_state })
}

/// All challenges in draw order, as comparable items (queries as one item).
#[derive(Debug, PartialEq)]
pub enum Ch {
    E(Ext4),
    Q(Vec<u64>),
}

pub fn challenges(o: &Outputs) -> Vec<(String, Ch)> {
    let mut v = Vec::new();
    for (i, c) in o.comp.iter().enumerate() {
        v.push((format!("comp[{i}]"), Ch::E(*c)));
    }
    v.push(("z".into(), Ch::E(o.z)));
    for (i, c) in o.deep.iter().enumerate() {
        v.push((format!("deep[{i}]"), Ch::E(*c)));
    }
    for (i, c) in o.folds.iter().enumerate() {
        v.push((format!("fold[{i}]"), Ch::E(*c)));
    }
    v.push(("queries".into(), Ch::Q(o.queries.clone())));
    v
}
