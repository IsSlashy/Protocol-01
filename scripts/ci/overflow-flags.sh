#!/usr/bin/env bash
# The overflow-checks guard of the SBF builds (run2, 2026-11-08; review repair 2026-11-09): reads the output of
# `cargo-build-sbf ... -- -v` and fails unless every crate it compiled for the SBF target gets overflow checks.
#
#   bash scripts/ci/overflow-flags.sh [--no-fresh] <build log>...   # exit 0, or 1 naming each crate without them
#
# Why: five verifier mutants (reports/t1.md, 2026-11-04: `+` to `-` in create_receipts, verify_fragment,
# verify_phase2_part and finalize) are caught only by an overflow panic inside the program. The unmutated programs
# never overflow on the suites' inputs, so the verifier v2 suite passes against a build without the checks (run2
# items, unnoticed-F1.log and unnoticed-F2.log, 2026-11-08).
#
# What it reads, per rustc command line for the SBF target, with rustc's own rule: the last `-C overflow-checks` value
# decides; with none, overflow checks follow debug assertions (the last `-C debug-assertions` value); with neither, they
# follow the optimisation level (on at opt-level 0, rustc's default when no `-C opt-level` or `-O` is given). cargo
# passes `-C overflow-checks=on` when the release profile turns them on and debug assertions off, `-C
# debug-assertions=on` alone when the profile turns both on, and nothing when it turns both off, so all three cases
# read right. RUSTFLAGS come after cargo's flags; the last value wins. Build scripts and proc macros (compiled for the
# host, without --target, not part of the .so) are not read; a crate compiled for any other --target fails, so a renamed
# SBF target cannot switch this guard off.
#
# Fresh crates: cargo prints no command line for a crate it finds fresh, so this reader cannot see their flags.
# - With --no-fresh, a log with any Fresh line fails: every crate must have been compiled, and read here, in this build.
#   Use it on a deploy build, from an empty target dir (the deploy recipe below), and after the fingerprints were
#   removed.
# - Without it, Fresh lines are accepted. sbf-litesvm.sh (build_one) makes that safe with a stamp in its SBF target dir:
#   the stamp exists only while every crate there was compiled under this guard and passed; a failed, interrupted or
#   foreign build removes it or leaves files newer than it, and the next build then removes cargo's fingerprints and
#   runs this reader with --no-fresh.
#
# A deploy must use bytes this guard read: either a .so listed in the MANIFEST of a `bash scripts/ci/sbf-litesvm.sh
# build` run (a MANIFEST line is written only after this guard passed for that build), or a build of its own:
#   CARGO_TARGET_DIR=<empty dir> cargo-build-sbf --manifest-path <program>/Cargo.toml -- --locked [--features mainnet] \
#     -v > build.log 2>&1 && bash scripts/ci/overflow-flags.sh --no-fresh build.log
# then compare the sha256 of the .so it wrote with the one deployed.
set -euo pipefail

no_fresh=0
if [ "${1:-}" = "--no-fresh" ]; then no_fresh=1; shift; fi
[ "$#" -gt 0 ] || { echo "usage: overflow-flags.sh [--no-fresh] <cargo-build-sbf -v log>..." >&2; exit 2; }
status=0
for log in "$@"; do
  [ -f "$log" ] || { echo "overflow-flags: no log at $log" >&2; status=1; continue; }
  # "<SBF crates read> <SBF crates without the checks> <Fresh lines> <crates for another target> <bad list>"
  verdict="$(tr -d '\r' < "$log" | awk '
    function on(v) { return v == "on" || v == "yes" || v == "y" || v == "true" }
    /^ *Fresh / { fresh++ }
    /Running `/ && / --crate-name / {
      line = $0; sub(/^[^`]*`/, "", line); sub(/`[^`]*$/, "", line)
      nt = split(line, tok, " ")
      name = ""; target = ""; oc = ""; da = ""; opt = "0"; zflag = 0
      for (i = 1; i <= nt; i++) {
        t = tok[i]; kv = ""
        if (t == "--crate-name") { name = tok[i + 1]; i++; continue }
        if (t == "--target") { target = tok[i + 1]; i++; continue }
        if (t ~ /^--target=/) { target = substr(t, 10); continue }
        if (t == "-O") { opt = "2"; continue }
        if (t == "-C" || t == "--codegen") { kv = tok[i + 1]; i++ }
        else if (t ~ /^-C./) { kv = substr(t, 3) }
        else if (t ~ /^--codegen=/) { kv = substr(t, 11) }
        else if ((t == "-Z" && tok[i + 1] ~ /overflow/) || (t ~ /^-Z./ && t ~ /overflow/)) { zflag = 1; continue }
        if (kv == "") continue
        gsub(/"/, "", kv); gsub(sprintf("%c", 39), "", kv)
        k = kv; v = ""
        if (index(kv, "=") > 0) { k = substr(kv, 1, index(kv, "=") - 1); v = substr(kv, index(kv, "=") + 1) }
        gsub(/_/, "-", k)
        if (k == "overflow-checks") oc = (v == "" ? "on" : v)
        else if (k == "debug-assertions") da = (v == "" ? "on" : v)
        else if (k == "opt-level") opt = v
      }
      if (target == "") next
      if (target !~ /^sbp?f/) { other++; bad = bad " " name "(target " target ")"; nb++; next }
      n++
      if (zflag) { bad = bad " " name "(-Z overflow flag)"; nb++; next }
      if (oc != "") { eff = on(oc); why = "overflow-checks=" oc }
      else if (da != "") { eff = on(da); why = "no overflow-checks flag, debug-assertions=" da }
      else { eff = (opt == "0"); why = "none, opt-level " opt }
      if (!eff) { bad = bad " " name "(" why ")"; nb++ }
    }
    END { printf "%d %d %d %d%s\n", n, nb, fresh, other, bad }
  ')"
  read -r n nb fresh other bad <<< "$verdict"
  if [ "$nb" -ne 0 ]; then
    echo "overflow-flags: $nb of $((n + other)) crates compiled for a target WITHOUT overflow checks, or for a target this guard does not know, in $log:$bad" >&2
    status=1
  elif [ "$no_fresh" -eq 1 ] && [ "$fresh" -ne 0 ]; then
    echo "overflow-flags: $log has $fresh Fresh lines under --no-fresh: those crates were not compiled in this build, so their flags were not read" >&2
    status=1
  elif [ "$n" -eq 0 ]; then
    # cargo -v names every fresh unit ("Fresh <crate>"); a log with neither a rustc line nor a Fresh line was not built
    # with -v, and reading it would prove nothing
    if [ "$fresh" -ne 0 ]; then
      echo "overflow-flags: $log: every crate fresh (accepted only on the caller's word that this target dir holds nothing this guard did not read)"
    else
      echo "overflow-flags: $log has no rustc command line and no Fresh line: not the output of cargo -v" >&2
      status=1
    fi
  else
    echo "overflow-flags: $log: $n crates compiled for the SBF target, every one with overflow checks on ($fresh Fresh lines)"
  fi
done
exit "$status"
