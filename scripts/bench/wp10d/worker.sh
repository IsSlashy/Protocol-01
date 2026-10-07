#!/usr/bin/env bash
# WP10d: the relayer worker run locally over HTTP (as in WP10c): worker.sh <tag> <port> <logdir>
# Relayer key BKUX (keys dir), its two operator buffers, the pool ALT, PoW on, no crank (the Railway worker cranks).
# No key or secret is printed: the keypair is a file the worker reads, the PoW secret and the RPC key are env only.
set -u
mkdir -p "$3/../network"
export NODE_OPTIONS="--require D:/Protocol-01-v2/scripts/bench/wp10d/netlog.cjs" P01_NETLOG="$(cygpath -w "$3/../network")\server-worker.jsonl" P01_NETLOG_TAG=worker
K='D:\Protocol-01-HQ\keys'
L="$3"
HELIUS_API_KEY="$(sed -n 's/^NEXT_PUBLIC_HELIUS_API_KEY=//p' /d/Styx/apps/web/.env.local | tr -d '\r\"')"
export P01_V2_RELAYER_KEYPAIR_FILE="$K\wp10b-relayer2-devnet-2026-10-05.json"
export P01_V2_RPC_URLS="https://devnet.helius-rpc.com/?api-key=$HELIUS_API_KEY"
export P01_V2_FIRST_SLOT=507493399 P01_V2_ALT=AUzwyFpMXPqhYjtN9LjVcGN6oLWZg8MPrbqF5SQ2Akbq P01_V2_EPOCH_SLOTS=750
export P01_V2_STATE_DIR="$(cygpath -w "$L")\state-$1" P01_V2_OPERATOR_BUFFERS="r2id9SNmno3hkbBn1ZYfqRW51ESyWSZ9oWK6EJnyy68,AoJuGVyoP9VvjVsJszPWw5bP5t8vf6GMAvdnQQPyPQuv" P01_V2_LISTEN="127.0.0.1:$2"
export P01_V2_POW_SECRET="$(tr -d '\r\n ' < /d/Protocol-01-HQ/keys/wp10c-pow-secret-devnet-2026-10-06.txt)"
export P01_V2_BUDGET_LAMPORTS=${BUDGET:-1217789430} P01_V2_MAX_LOSS_LAMPORTS=${MAXLOSS:-300000000} P01_V2_MAX_QUEUED=64
unset HELIUS_API_KEY
cd /d/Protocol-01-v2
exec node node_modules/tsx/dist/cli.mjs packages/pool-core/src/server/main.ts >> "$L/worker-$1.log" 2>&1
