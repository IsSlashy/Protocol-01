//! [run2 2026-11-08] Every on-chain program build keeps `overflow-checks`.
//!
//! Why a guard: the five verifier mutants 16, 18, 23, 30 and 41 of the T1 campaign (`+` to `-` in
//! create_receipts, verify_fragment, verify_phase2_part and finalize) are caught only by an "attempt to subtract
//! with overflow" panic inside the program (reports/t1.md, 2026-11-04 16:00). The unmutated programs never overflow
//! on the suites' inputs, so no suite fails when a build loses the checks: a profile edit would drop them silently.
//!
//! Where a program build gets the setting: cargo-build-sbf runs cargo on programs/<name>/Cargo.toml, a member of
//! the ROOT workspace, so cargo reads the root manifest's profiles (Cargo.toml [profile.release]) and every
//! .cargo/config.toml from the program's folder up, a config key winning over the manifest's. v2/Cargo.toml's
//! profiles (winter-math's package override, [profile.measure]) apply only to builds run in the v2 workspace, never
//! to a program build: cargo reads profiles from the workspace root only.
//!
//! This file checks those sources, with no build: the root manifest sets it, no profile entry, rustflags line or
//! committed script turns it off, every program crate is a root member with no nearer cargo config, no other cargo
//! config file (the root's legacy `.cargo/config`, one in a folder above the repository, CARGO_HOME's) touches a
//! profile or rustflags, and every program Anchor.toml deploys is one of those crates. What the compiler actually
//! received is checked at build time by scripts/ci/overflow-flags.sh, which scripts/ci/sbf-litesvm.sh (build_one)
//! runs on every SBF build.
//!
//! Limits of a source scan (the build-time reader covers each one): an environment variable or a command-line flag
//! given by hand, and a committed script that spells the value through a variable (`v=off; ... overflow-checks=$v`)
//! instead of writing it out.
//!
//! P01_REPO_ROOT (optional) points the checks at another copy of the repository; the guard's mutation runs use it.
use std::fs;
use std::path::{Path, PathBuf};

fn repo() -> PathBuf {
    match std::env::var("P01_REPO_ROOT") {
        Ok(p) => PathBuf::from(p),
        Err(_) => Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."),
    }
}

fn read(rel: &str) -> String {
    let p = repo().join(rel);
    fs::read_to_string(&p).unwrap_or_else(|e| panic!("read {}: {e}", p.display()))
}

/// The line without its comment: from the first `#` that is not inside a string.
fn code(line: &str) -> &str {
    let (mut in_str, mut quote) = (false, ' ');
    for (i, c) in line.char_indices() {
        match c {
            '"' | '\'' if !in_str => (in_str, quote) = (true, c),
            c if in_str && c == quote => in_str = false,
            '#' if !in_str => return &line[..i],
            _ => {}
        }
    }
    line
}

/// (line number, table header, code) of every line of a TOML file; the header of the table the line sits in, without
/// brackets ("" before the first header).
fn toml_lines(text: &str) -> Vec<(usize, String, String)> {
    let mut table = String::new();
    let mut out = vec![];
    for (i, raw) in text.lines().enumerate() {
        let c = code(raw).trim().to_string();
        if c.starts_with('[') {
            table = c.trim_matches(|ch| ch == '[' || ch == ']').trim().to_string();
        }
        out.push((i + 1, table.clone(), c));
    }
    out
}

fn mentions_overflow_checks(s: &str) -> bool {
    let l = s.to_ascii_lowercase();
    l.contains("overflow-checks") || l.contains("overflow_checks")
}

/// `overflow-checks = true`, spaces aside.
fn is_on(c: &str) -> bool {
    c.split_whitespace().collect::<String>() == "overflow-checks=true"
}

/// The two files whose [profile.*] tables every program build reads.
const PROFILE_FILES: [&str; 2] = ["Cargo.toml", ".cargo/config.toml"];

#[test]
fn the_root_release_profile_sets_overflow_checks() {
    for f in PROFILE_FILES {
        let set = toml_lines(&read(f)).iter().any(|(_, t, c)| t == "profile.release" && is_on(c));
        assert!(
            set,
            "{f} [profile.release] no longer says `overflow-checks = true`. Both files set it today (the config wins for \
             a cargo run inside the repo); without it a program build compiles with wrapping arithmetic and the \
             overflow panics that catch five verifier mutants (reports/t1.md) disappear."
        );
    }
}

#[test]
fn no_profile_entry_turns_overflow_checks_off() {
    let mut bad = vec![];
    for f in PROFILE_FILES {
        for (n, t, c) in toml_lines(&read(f)) {
            if !mentions_overflow_checks(&c) {
                continue;
            }
            // Anything but a plain `overflow-checks = true` in a [profile...] table: `false`, a package or
            // build-override entry that says false, a `-C overflow-checks=off` in rustflags, an inline table.
            if !(t.starts_with("profile.") && is_on(&c)) {
                bad.push(format!("{f}:{n} [{t}] {c}"));
            }
        }
    }
    assert!(bad.is_empty(), "a root profile or rustflags entry can turn overflow checks off for a program build: {bad:#?}");
}

/// programs/<name>/Cargo.toml with a cdylib: the on-chain programs. The test programs under programs/*/tests/ are
/// their own workspaces and are never deployed. "cdylib" anywhere in the manifest's code counts, so a crate-type
/// array written over several lines, or a `lib = { ... }` inline table, still makes the crate a program here.
fn program_crates() -> Vec<(String, String)> {
    let mut v = vec![];
    for e in fs::read_dir(repo().join("programs")).expect("programs/") {
        let dir = e.unwrap().path();
        let m = dir.join("Cargo.toml");
        let Ok(text) = fs::read_to_string(&m) else { continue };
        if !toml_lines(&text).iter().any(|(_, _, c)| c.contains("cdylib")) {
            continue;
        }
        let name = toml_lines(&text)
            .iter()
            .find(|(_, t, c)| t == "package" && c.starts_with("name"))
            .map(|(_, _, c)| c.split('=').nth(1).unwrap().trim().trim_matches('"').to_string())
            .expect("package name");
        v.push((dir.file_name().unwrap().to_string_lossy().to_string(), name));
    }
    v.sort();
    v
}

/// The string items of `[workspace] <key> = [ ... ]` in the root manifest.
fn workspace_list(key: &str) -> Vec<String> {
    let mut items = vec![];
    let mut inside = false;
    for (_, t, c) in toml_lines(&read("Cargo.toml")) {
        if t != "workspace" {
            continue;
        }
        if !inside && c.starts_with(key) && c[key.len()..].trim_start().starts_with('=') {
            inside = true;
        }
        if inside {
            items.extend(c.split('"').skip(1).step_by(2).map(str::to_string));
            if c.contains(']') {
                inside = false;
            }
        }
    }
    items
}

#[test]
fn every_program_builds_under_the_root_profiles() {
    let programs = program_crates();
    let names: Vec<&str> = programs.iter().map(|(d, _)| d.as_str()).collect();
    assert!(names.contains(&"zk_shielded") && names.contains(&"p01_stark_verifier_v2"), "program crates found: {names:?}");
    let members = workspace_list("members");
    let exclude = workspace_list("exclude");
    let mut bad = vec![];
    for (dir, _) in &programs {
        let rel = format!("programs/{dir}");
        let manifest = read(&format!("{rel}/Cargo.toml"));
        // A member's own [profile] or [workspace] would either be ignored (cargo warns) or make it a workspace of its
        // own, whose release profile has no overflow-checks unless it says so.
        if !members.contains(&rel) || exclude.iter().any(|x| rel.starts_with(x.as_str())) {
            bad.push(format!("{rel} is not a member of the root workspace"));
        }
        for (n, t, _) in toml_lines(&manifest) {
            if t == "workspace" || t.starts_with("profile") {
                bad.push(format!("{rel}/Cargo.toml:{n} has a [{t}] table"));
            }
        }
        // A config file nearer to the program than the repo's own is read first and wins.
        for d in [rel.clone(), "programs".to_string()] {
            for f in ["config", "config.toml"] {
                if repo().join(&d).join(".cargo").join(f).exists() {
                    bad.push(format!("{d}/.cargo/{f} exists"));
                }
            }
        }
    }
    assert!(bad.is_empty(), "a program build would not read the root release profile: {bad:#?}");
}

/// The lines of a cargo config file that could change a program build's profile: a [profile...] table, an
/// overflow-checks or debug-assertions key, a rustflags key (in [build], [target...] or [env]).
fn profile_lines(path: &Path) -> Vec<String> {
    let Ok(text) = fs::read_to_string(path) else { return vec![] };
    toml_lines(&text)
        .into_iter()
        .filter(|(_, t, c)| {
            let l = c.to_ascii_lowercase();
            !c.is_empty()
                && (t.starts_with("profile")
                    || mentions_overflow_checks(&l)
                    || l.contains("debug-assertions")
                    || l.contains("debug_assertions")
                    || l.contains("rustflags"))
        })
        .map(|(n, t, c)| format!("{}:{n} [{t}] {c}", path.display()))
        .collect()
}

#[test]
fn no_other_cargo_config_touches_the_profiles() {
    let root = repo();
    let mut bad = vec![];
    // cargo prefers the legacy name: with both files present it reads `.cargo/config` and ignores config.toml
    // ("both .cargo/config and .cargo/config.toml exist. Using .cargo/config", review of 2026-11-09), so the root
    // profile checked above would no longer apply at all
    if root.join(".cargo").join("config").exists() {
        bad.push(format!("{}/.cargo/config exists: cargo reads it instead of .cargo/config.toml", root.display()));
    }
    // cargo also reads every .cargo/config(.toml) in the folders above the one it runs in, then CARGO_HOME's
    let root_abs = fs::canonicalize(&root).unwrap_or(root.clone());
    let mut outer: Vec<PathBuf> = root_abs.ancestors().skip(1).map(|a| a.join(".cargo")).collect();
    // CARGO_HOME, else the home folder cargo uses (USERPROFILE on Windows, HOME elsewhere) + .cargo
    let user_home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" });
    let home = std::env::var_os("CARGO_HOME").map(PathBuf::from);
    outer.extend(home.or_else(|| user_home.map(|h| PathBuf::from(h).join(".cargo"))));
    for d in outer {
        for f in ["config", "config.toml"] {
            bad.extend(profile_lines(&d.join(f)));
        }
    }
    assert!(
        bad.is_empty(),
        "a cargo config other than the repository's .cargo/config.toml can change a program build's profile: {bad:#?}"
    );
}

#[test]
fn every_deployed_program_is_one_of_those_crates() {
    let crates: Vec<String> = program_crates().into_iter().map(|(_, n)| n).collect();
    let mut deployed = vec![];
    for (_, t, c) in toml_lines(&read("Anchor.toml")) {
        if t.starts_with("programs.") && c.contains('=') {
            deployed.push(c.split('=').next().unwrap().trim().to_string());
        }
    }
    assert!(deployed.iter().any(|d| d == "zk_shielded"), "Anchor.toml names no zk_shielded: {deployed:?}");
    for d in &deployed {
        assert!(crates.contains(d), "Anchor.toml deploys `{d}`, which is not a program crate checked here: {crates:?}");
    }
}

/// Every file under `dir`, recursively.
fn files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd {
        let p = e.unwrap().path();
        if p.is_dir() {
            files(&p, out);
        } else {
            out.push(p);
        }
    }
}

#[test]
fn no_committed_script_overrides_overflow_checks() {
    let root = repo();
    let mut list = vec![root.join("Anchor.toml"), root.join("package.json")];
    for d in ["scripts", ".github"] {
        files(&root.join(d), &mut list);
    }
    let mut bad = vec![];
    for p in list {
        let Ok(text) = fs::read_to_string(&p) else { continue };
        for (i, line) in text.lines().enumerate() {
            let l = line.to_ascii_lowercase();
            // CARGO_PROFILE_<NAME>_OVERFLOW_CHECKS, or an overflow-checks setting that is not on (in a --config
            // argument, a RUSTFLAGS value, a here-document): a build run by this script would lose the checks.
            let env = l.contains("cargo_profile_") && l.contains("overflow_checks");
            let off = ["overflow-checks", "overflow_checks"].iter().any(|k| {
                l.match_indices(k).any(|(at, _)| {
                    let rest = l[at + k.len()..].trim_start_matches(|c: char| c == ' ' || c == '"' || c == '\'');
                    let v = rest.strip_prefix('=').map(|r| r.trim_start_matches(|c: char| c == ' ' || c == '"' || c == '\''));
                    matches!(v, Some(v) if ["false", "off", "no", "n", "0"].iter().any(|x| v.starts_with(x)))
                })
            });
            if env || off {
                bad.push(format!("{}:{} {}", p.strip_prefix(&root).unwrap_or(&p).display(), i + 1, line.trim()));
            }
        }
    }
    assert!(bad.is_empty(), "a committed script or workflow turns overflow checks off for the builds it runs: {bad:#?}");
}
