//! `p01-poseidon2-emit [ts|json]` prints the constants for other languages (default: ts).
fn main() {
    let which = std::env::args().nth(1).unwrap_or_else(|| "ts".into());
    match which.as_str() {
        "ts" | "typescript" => print!("{}", p01_poseidon2::emit::typescript()),
        "json" => print!("{}", p01_poseidon2::emit::json()),
        other => {
            eprintln!("unknown format {other:?}; use ts or json");
            std::process::exit(2);
        }
    }
}
