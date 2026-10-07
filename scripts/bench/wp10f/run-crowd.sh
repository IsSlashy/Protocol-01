#!/usr/bin/env bash
# Test tooling (WP10f item 5, devnet only, not product code): the live test crowd and the pass-3 flows
# (crowd-live.mts), detached; restart-safe (journal in the run dir).
#   P01_RUN_DIR=<v2-run dir> P01_ENV_FILE=<.env with NEXT_PUBLIC_HELIUS_API_KEY> run-crowd.sh
# The RPC key is read into the environment, never printed. --fallback-funder is our bench key: test setup, labelled
# as ours in the ground truth.
set -u
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
G=${P01_RUN_DIR:?set P01_RUN_DIR to the v2-run dir}
L=$G/logs/v2f-wp10f/live
mkdir -p "$L" "$G/logs/v2f-wp10f/network"
export HELIUS_API_KEY="$(sed -n 's/^NEXT_PUBLIC_HELIUS_API_KEY=//p' "${P01_ENV_FILE:-/d/Styx/apps/web/.env.local}" | tr -d '\r"')"
export NODE_OPTIONS="--max-old-space-size=8192 --require $(cygpath -m "$ROOT")/scripts/bench/wp10d/netlog.cjs"
export P01_NETLOG="$(cygpath -w "$G/logs/v2f-wp10f/network")\client-crowd.jsonl" P01_NETLOG_TAG=crowd
cd "$ROOT"
exec node node_modules/tsx/dist/cli.mjs scripts/bench/wp10f/crowd-live.mts --dir D:/Protocol-01-HQ/wp10f-live --truth "$(cygpath -m "$G/forensics-v2/ground-truth/wp10f")" --keys D:/Protocol-01-HQ/keys/wp10f-2026-10-07 --base http://127.0.0.1:8790 --fallback-funder D:/Protocol-01-HQ/keys/bench-devnet-2026-09-22.json >> "$L/crowd.log" 2>&1
