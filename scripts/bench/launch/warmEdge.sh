#!/usr/bin/env bash
# Launch (founder 2026-10-07 point 73): fill the Vercel edge with every completed mirror window once, right after a
# deployment, so the first wallets do not wait for the worker (cold edge measured 382 s for 1,191 windows, warm 20 s).
# Read-only GETs of the two public queries; costs one window set of Railway egress (262,144 B per window today).
#   scripts/bench/launch/warmEdge.sh <base> <out.txt>      e.g. https://styx.cash
set -u
B="${1%/}"
OUT="$2"
LAST=$(curl -s "$B/api/v2/mirror?last=1" | sed 's/[^0-9]//g')
[ -n "$LAST" ] || { echo "no ?last answer from $B" >&2; exit 1; }
date -u +%FT%TZ > "$OUT"
export B
seq 0 "$LAST" | xargs -P 8 -I{} sh -c 'curl -s -o /dev/null -w "{} %{http_code} %{size_download} %header{x-vercel-cache}\n" "$B/api/v2/mirror?epoch={}"' >> "$OUT"
date -u +%FT%TZ >> "$OUT"
awk 'NF==4{n++; if($2!=200)bad++; if($3>m)m=$3; c[$4]++} END{printf "windows %d non200 %d max %d", n, bad+0, m; for(k in c) printf " %s=%d", k, c[k]; print ""}' "$OUT"
