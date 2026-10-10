#!/usr/bin/env bash
# perf-2026-10-10: the bench wallets' mirror, a local worker apart from the relayer under test (as in WP10c run l53).
# Its key is a throwaway, never funded: it runs no flow, no crank. Usage: mirror.sh <state dir> <port> <log file>
set -u
REPO=/d/Protocol-01-speed
W=/d/Protocol-01-runs/perf-2026-10-10/speed-work
HELIUS_API_KEY="$(sed -n 's/^NEXT_PUBLIC_HELIUS_API_KEY=//p' /d/Styx/apps/web/.env.local | tr -d '\r"')"
export P01_V2_RPC_URLS="https://devnet.helius-rpc.com/?api-key=$HELIUS_API_KEY"
unset HELIUS_API_KEY
export P01_V2_RELAYER_KEYPAIR_FILE="$(cygpath -w $W/keys/mirror-throwaway.json)"
export P01_V2_FIRST_SLOT=507493399 P01_V2_ALT=AUzwyFpMXPqhYjtN9LjVcGN6oLWZg8MPrbqF5SQ2Akbq P01_V2_EPOCH_SLOTS=750
export P01_V2_STATE_DIR="$(cygpath -w "$1")" P01_V2_LISTEN="127.0.0.1:$2"
cd "$REPO" || exit 1
exec node node_modules/tsx/dist/cli.mjs packages/pool-core/src/server/main.ts >> "$3" 2>&1
