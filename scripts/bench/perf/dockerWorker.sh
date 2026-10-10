#!/usr/bin/env bash
# perf-2026-10-10 (lane SPEED): the v2 worker bundle in Docker with a CPU cap, against devnet, on the local TEST relayer
# key BKUXbR9c and its two operator buffers (never the production key G2zooj1B). Production-like settings: 500 MB,
# node 22, headroom 300, max running 2, PoW on, no crank (the production crank serves the pool), no OHTTP.
# Usage: [EXTRA_ENV='-e NAME=value'] dockerWorker.sh <image tag> <cpus> <host port> <container name>
# Secrets go through the environment of `docker run -e NAME` (no value on any command line, nothing printed).
set -u
export MSYS_NO_PATHCONV=1
IMG=$1; CPUS=$2; PORT=$3; NAME=$4
K='D:\Protocol-01-HQ\keys'
HELIUS_API_KEY="$(sed -n 's/^NEXT_PUBLIC_HELIUS_API_KEY=//p' /d/Styx/apps/web/.env.local | tr -d '\r"')"
export P01_V2_RPC_URLS="https://devnet.helius-rpc.com/?api-key=$HELIUS_API_KEY"
unset HELIUS_API_KEY
export P01_V2_RELAYER_SECRET_KEY="$(cat "$K\\wp10b-relayer2-devnet-2026-10-05.json")"
export P01_V2_POW_SECRET="$(cat "$K\\wp10c-pow-secret-devnet-2026-10-06.txt" | tr -d '\r\n ')"
docker rm -f "$NAME" >/dev/null 2>&1
exec docker run -d --name "$NAME" --cpus "$CPUS" --memory 500m -p "127.0.0.1:$PORT:8080" \
  -v styx-speed-state:/data \
  -e P01_V2_RPC_URLS -e P01_V2_RELAYER_SECRET_KEY -e P01_V2_POW_SECRET \
  -e P01_V2_FIRST_SLOT=507493399 -e P01_V2_ALT=AUzwyFpMXPqhYjtN9LjVcGN6oLWZg8MPrbqF5SQ2Akbq -e P01_V2_EPOCH_SLOTS=750 \
  -e P01_V2_STATE_DIR=/data/state -e P01_V2_LISTEN=0.0.0.0:8080 \
  -e P01_V2_OPERATOR_BUFFERS=r2id9SNmno3hkbBn1ZYfqRW51ESyWSZ9oWK6EJnyy68,AoJuGVyoP9VvjVsJszPWw5bP5t8vf6GMAvdnQQPyPQuv \
  -e P01_V2_BUDGET_LAMPORTS=1217789430 -e P01_V2_MAX_LOSS_LAMPORTS=300000000 \
  -e P01_V2_MAX_QUEUED=64 -e P01_V2_MAX_RUNNING=2 -e P01_V2_HEADROOM_SLOTS=300 \
  -e P01_V2_STAGE_LOG=1 ${EXTRA_ENV:-} \
  "$IMG"
