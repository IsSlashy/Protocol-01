#!/usr/bin/env bash
# The overflow-checks guard of the SBF builds (run2, 2026-11-08): reads the output of `cargo-build-sbf ... -- -v` and
# fails unless every crate it compiled for the SBF target got overflow checks on.
#
#   bash scripts/ci/overflow-flags.sh <build log>...     # exit 0, or 1 naming each crate without them
#
# Why: five verifier mutants (reports/t1.md, 2026-11-04: `+` to `-` in create_receipts, verify_fragment,
# verify_phase2_part and finalize) are caught only by an overflow panic inside the program. The unmutated programs
# never overflow on the suites' inputs, so a build that lost the checks would pass every suite.
#
# What it reads: cargo passes `-C overflow-checks=on` to rustc when the release profile turns them on and nothing at all
# when it does not (rustc's own default in a release build is off), so a crate without the flag fails. A later flag
# with another value fails too: RUSTFLAGS come after cargo's flags and rustc keeps the last value. Build scripts and
# proc macros (compiled for the host, not for the .so) are not read.
#
# A crate cargo finds fresh prints no command line: it was compiled, and read by this guard, in an earlier build in the
# same target dir. A change to a profile, to an environment override of one or to RUSTFLAGS changes every fingerprint,
# so the build after it recompiles every crate and this guard reads them all. sbf-litesvm.sh builds into a target dir
# of its own (and CI starts from an empty one); a target dir shared with other builds can hold a crate compiled
# without this guard.
set -euo pipefail

[ "$#" -gt 0 ] || { echo "usage: overflow-flags.sh <cargo-build-sbf -v log>..." >&2; exit 2; }
status=0
for log in "$@"; do
  [ -f "$log" ] || { echo "overflow-flags: no log at $log" >&2; status=1; continue; }
  # one line per rustc command for the SBF target: "<crate> <last overflow-checks value, or none>"
  verdict="$(tr -d '\r' < "$log" | awk '
    /Running `/ && / --crate-name / && /--target sbp?f/ {
      name = $0; sub(/.* --crate-name /, "", name); sub(/ .*/, "", name)
      rest = $0; v = "none"
      while (match(rest, /overflow[-_]checks=[a-z]+/)) { v = substr(rest, RSTART + 16, RLENGTH - 16); rest = substr(rest, RSTART + RLENGTH) }
      n++
      if (v != "on" && v != "yes" && v != "y" && v != "true") { bad = bad " " name "(" v ")"; nb++ }
    }
    END { printf "%d %d%s\n", n, nb, bad }
  ')"
  read -r n nb bad <<< "$verdict"
  if [ "$nb" -ne 0 ]; then
    echo "overflow-flags: $nb of $n crates compiled for the SBF target WITHOUT overflow checks in $log:$bad" >&2
    status=1
  elif [ "$n" -eq 0 ]; then
    # cargo -v names every fresh unit ("Fresh <crate>"); a log with neither a rustc line nor a Fresh line was not built
    # with -v, and reading it would prove nothing
    if tr -d '\r' < "$log" | grep -Eq '^ *Fresh '; then
      echo "overflow-flags: $log: every crate fresh (compiled and read by an earlier build in this target dir)"
    else
      echo "overflow-flags: $log has no rustc command line and no Fresh line: not the output of cargo -v" >&2
      status=1
    fi
  else
    echo "overflow-flags: $log: $n crates compiled for the SBF target, every one with overflow checks on"
  fi
done
exit "$status"
