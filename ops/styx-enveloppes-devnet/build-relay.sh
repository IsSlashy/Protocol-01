#!/usr/bin/env bash
# Rebuild the deploy folder of the devnet envelope relay from git, then compare it with DEPLOYED.sha256. No deploy.
#
#   build-relay.sh <out-dir> [--wrapper-rev REV] [--worker-rev REV] [--deps DIR]
#
#   --wrapper-rev  revision of Dockerfile, server.mjs, railway.json, package.json, package-lock.json (default
#                  1b6094737ffd7191ec37ee110cc051db057d6a96, the set of the live deployment 01ff0cf1 of 2026-12-03;
#                  472113ff4cac86f3e624481d2e4c0ac53bc05b49 is the set deployed on 2026-11-29; HEAD builds the next one)
#   --worker-rev   revision whose ops/styx-v2-ticker bundle becomes worker.mjs (default
#                  2ca2e6ce69831adae81b679e064cf4be0d681ba9, the worker of the live deployment 01ff0cf1, relay D75;
#                  3f9db78c00c7be12a1e3a5f856727fc6c43812ae is the trial revision of 2026-11-29)
#                  The defaults are the revisions of the last deployment recorded in DEPLOYED.sha256 (deployed.test.mjs).
#   --deps         an existing checkout whose pnpm-lock.yaml is byte-identical to the worker revision's: its
#                  node_modules and packages/pool-core/node_modules are linked instead of a fresh
#                  `pnpm install --frozen-lockfile` (the install costs RAM; the lock check keeps the result equal)
#
# Steps: git archive of the worker revision into <out-dir>/src; dependencies; `node ops/styx-v2-ticker/build.mjs`
# from the root of that tree; <out-dir>/deploy gets worker.mjs plus the five wrapper files from `git show`;
# <out-dir>/SHA256SUMS lists them. The bundle names each module by its path relative to the build's working
# directory (a `// <path>` comment, and the key of each CommonJS wrapper), so worker.mjs also gets a normalized hash:
# normalize-bundle.cjs cuts those paths back to the path inside their checkout. The normalized hash is the one that
# ties a rebuild to the deployed bundle.
# Exit 0 when every hash recorded for the chosen revisions in DEPLOYED.sha256 matches, 1 otherwise.
set -u
here=$(cd "$(dirname "$0")" && pwd)
repo=$(git -C "$here" rev-parse --show-toplevel) || exit 2
out=${1:?usage: build-relay.sh <out-dir> [--wrapper-rev REV] [--worker-rev REV] [--deps DIR]}
shift
wrapper_rev=1b6094737ffd7191ec37ee110cc051db057d6a96
worker_rev=2ca2e6ce69831adae81b679e064cf4be0d681ba9
deps=
while [ $# -gt 0 ]; do
  case "$1" in
    --wrapper-rev) wrapper_rev=$2; shift 2 ;;
    --worker-rev) worker_rev=$2; shift 2 ;;
    --deps) deps=$2; shift 2 ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
done
wrapper_rev=$(git -C "$repo" rev-parse --verify "$wrapper_rev^{commit}") || exit 2
worker_rev=$(git -C "$repo" rev-parse --verify "$worker_rev^{commit}") || exit 2
[ -e "$out" ] && { echo "$out exists: give a new directory" >&2; exit 2; }
mkdir -p "$out/src" "$out/deploy" || exit 2
echo "wrapper $wrapper_rev"
echo "worker  $worker_rev"

git -C "$repo" archive --format=tar "$worker_rev" | tar -x -C "$out/src" || exit 2
if [ -n "$deps" ]; then
  if ! cmp -s "$deps/pnpm-lock.yaml" "$out/src/pnpm-lock.yaml"; then echo "--deps: pnpm-lock.yaml differs from $worker_rev" >&2; exit 2; fi
  # the links are removed again right after the build: a later `rm -rf <out-dir>` must never walk into $deps
  links=()
  link() {
    if command -v cygpath >/dev/null; then
      powershell.exe -NoProfile -Command "New-Item -ItemType Junction -Path '$(cygpath -w "$1")' -Target '$(cygpath -w "$2")' | Out-Null" || return 1
    else
      ln -s "$2" "$1" || return 1
    fi
    links+=("$1")
  }
  unlink_all() {
    for l in "${links[@]}"; do
      if command -v cygpath >/dev/null; then
        powershell.exe -NoProfile -Command "\$i = Get-Item -Force '$(cygpath -w "$l")'; if (\$i.LinkType -eq 'Junction') { \$i.Delete() }"
      else
        rm "$l"
      fi
    done
  }
  trap unlink_all EXIT
  link "$out/src/node_modules" "$deps/node_modules" || exit 2
  if [ -d "$deps/packages/pool-core/node_modules" ]; then link "$out/src/packages/pool-core/node_modules" "$deps/packages/pool-core/node_modules" || exit 2; fi
  echo "deps linked from $deps (same pnpm-lock.yaml)"
else
  (cd "$out/src" && pnpm install --frozen-lockfile --ignore-scripts) || exit 2
fi
(cd "$out/src" && node ops/styx-v2-ticker/build.mjs) || exit 2
if [ -n "$deps" ]; then unlink_all; links=(); fi

cp "$out/src/ops/styx-v2-ticker/dist/ticker.mjs" "$out/deploy/worker.mjs" || exit 2
for f in Dockerfile package.json package-lock.json railway.json server.mjs; do
  git -C "$repo" show "$wrapper_rev:ops/styx-enveloppes-devnet/$f" > "$out/deploy/$f" || exit 2
done
(cd "$out/deploy" && sha256sum Dockerfile package.json package-lock.json railway.json server.mjs worker.mjs) > "$out/SHA256SUMS"
normalized=$(node "$here/normalize-bundle.cjs" "$out/deploy/worker.mjs") || exit 2
echo "$normalized  worker.mjs (normalized module paths)" >> "$out/SHA256SUMS"
cat "$out/SHA256SUMS"

# DEPLOYED.sha256 lines: <sha256> <wrapper-rev|worker-rev> <rev> <name>
status=0
checked=0
while read -r sum kind rev name; do
  case "$sum" in ''|'#'*) continue ;; esac
  if [ "$kind" = wrapper-rev ] && [ "$(git -C "$repo" rev-parse "$rev^{commit}")" != "$wrapper_rev" ]; then continue; fi
  if [ "$kind" = worker-rev ] && [ "$(git -C "$repo" rev-parse "$rev^{commit}")" != "$worker_rev" ]; then continue; fi
  if [ "$name" = worker.mjs-normalized ]; then got=$normalized; else got=$(sha256sum "$out/deploy/$name" | cut -d' ' -f1); fi
  checked=$((checked + 1))
  if [ "$got" = "$sum" ]; then echo "match    $name"; else echo "MISMATCH $name: built $got, deployed $sum"; status=1; fi
done < "$here/DEPLOYED.sha256"
echo "$checked recorded hashes checked"
[ "$checked" -eq 0 ] && echo "no hash is recorded for these revisions: this build is not compared with any deployment"
exit $status
