#!/usr/bin/env bash
# WP10d: the v2 web app run locally (next dev) in the role of the Vercel deployment: web.sh <port> <worker port> <logdir>
# The Vercel routes forward relays to the local worker; the mirror reads the chain itself. The mirror's service key is a
# throwaway key made here (it signs nothing in worker mode). Nothing secret is printed.
set -u
mkdir -p "$3/../network"
export NODE_OPTIONS="--require D:/Protocol-01-v2/scripts/bench/wp10d/netlog.cjs" P01_NETLOG="$(cygpath -w "$3/../network")\server-vercel.jsonl" P01_NETLOG_TAG=vercel
L="$3"
HELIUS_API_KEY="$(sed -n 's/^NEXT_PUBLIC_HELIUS_API_KEY=//p' /d/Styx/apps/web/.env.local | tr -d '\r\"')"
export NEXT_PUBLIC_STYX_V2=1 NEXT_PUBLIC_HELIUS_API_KEY="$HELIUS_API_KEY" NEXT_PUBLIC_P01_V2_ERA=0
export P01_V2_RPC_URLS="https://devnet.helius-rpc.com/?api-key=$HELIUS_API_KEY" P01_V2_ERA=0 P01_V2_FIRST_SLOT=507493399 P01_V2_EPOCH_SLOTS=750
export P01_V2_ALT=AUzwyFpMXPqhYjtN9LjVcGN6oLWZg8MPrbqF5SQ2Akbq P01_V2_WORKER_URL="http://127.0.0.1:$2"
export P01_V2_POW_SECRET="$(tr -d '\r\n ' < /d/Protocol-01-HQ/keys/wp10c-pow-secret-devnet-2026-10-06.txt)"
cd /d/Protocol-01-v2/apps/web
export P01_V2_RELAYER_SECRET_KEY="$(node -e 'const {Keypair}=require("@solana/web3.js");process.stdout.write(JSON.stringify([...Keypair.generate().secretKey]))')"
unset HELIUS_API_KEY
exec node ../../node_modules/next/dist/bin/next dev --turbopack -p "$1" >> "$L/web-$1.log" 2>&1
