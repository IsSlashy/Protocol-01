#!/usr/bin/env bash
# perf-2026-10-10 (lane SPEED): one latency configuration: N sequential exit payments of 0.0016 SOL through the worker
# on <port>, the wallets' mirror on 8790; then the worker's own log for the same window.
# Usage: run.sh <tag> <worker port> <container name or 'none'> <ids csv>
set -u
TAG=$1; PORT=$2; NAME=$3; IDS=$4
L=/d/Protocol-01-runs/perf-2026-10-10/logs/speed
W=/d/Protocol-01-runs/perf-2026-10-10/speed-work
cd /d/Protocol-01-speed || exit 1
HELIUS_API_KEY="$(sed -n 's/^NEXT_PUBLIC_HELIUS_API_KEY=//p' /d/Styx/apps/web/.env.local | tr -d '\r"')"
export HELIUS_API_KEY
date -u +%FT%TZ > "$L/r-$TAG.start"
node --max-old-space-size=8000 node_modules/tsx/dist/cli.mjs scripts/bench/perf/latency.mts --base "http://127.0.0.1:$PORT" \
  --mirror-base http://127.0.0.1:8790 --vault-dir "$(cygpath -w $W/vaults)" --win-cache "$(cygpath -w $W/wincache)" \
  --ids "$IDS" --pay 1600000 --exit 1 --no-guard-wait 1 --tag "$TAG" --out "$(cygpath -w $L/r-$TAG.json)" > "$L/r-$TAG.out" 2>&1
echo "rc=$?" >> "$L/r-$TAG.out"
if [ "$NAME" != none ]; then docker logs -t --since "$(cat $L/r-$TAG.start)" "$NAME" > "$L/r-$TAG.worker.log" 2>&1; fi
tail -1 "$L/r-$TAG.out"
