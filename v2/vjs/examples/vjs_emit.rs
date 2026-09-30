//! Writes the SMT-LIB problems of the value template (`p01_vjs::smt`): the
//! theorem at W = 40 (path depth 22, slots below 2^63) and at W = 4 (depth 3,
//! slots below 2^6), and one variant per constraint with that constraint
//! removed, into the directory its one argument names.
//!
//! cargo run --release -p p01-vjs --features std --example vjs_emit -- <dir>
use std::fs;
use std::path::PathBuf;

use p01_vjs::smt::{emit, variants, Options};

fn main() {
    let dir = PathBuf::from(std::env::args().nth(1).expect("an output directory"));
    fs::create_dir_all(&dir).unwrap();
    for (label, base) in [("w40", Options::production()), ("w4", Options::small())] {
        fs::write(dir.join(format!("theorem-{label}.smt2")), emit(&base)).unwrap();
        let mut list = String::new();
        for (n, t) in variants(&base).into_iter().enumerate() {
            let o = Options { removed: Some(t), ..base.clone() };
            let name = format!("variant-{label}-{n:04}.smt2");
            fs::write(dir.join(&name), emit(&o)).unwrap();
            list.push_str(&format!("{name}\t{t:?}\n"));
        }
        fs::write(dir.join(format!("variants-{label}.tsv")), list).unwrap();
    }
    println!("written to {}", dir.display());
}
