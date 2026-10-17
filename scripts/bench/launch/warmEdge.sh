#!/usr/bin/env bash
# Launch (founder 2026-10-07 point 73): fill the Vercel edge with every completed mirror window once, right after a
# deployment, so the first wallets do not wait for the worker (cold edge measured 382 s for 1,191 windows, warm 20 s).
# rangeblocks-2026-10-17: then every completed range of 256 epochs, and the ranges of 16 after the last of them (the
# ones a cold sync asks, packages/pool-core/src/transport/http.ts); an older worker answers 400 there, said below.
# Read-only GETs of the public queries; costs one window set of Railway egress (262,144 B per window today) and about
# the history's bytes once more for the ranges.
#   scripts/bench/launch/warmEdge.sh <base> <out.txt>      e.g. https://styx.cash
set -u
B="${1%/}"
OUT="$2"
LAST=$(curl -s "$B/api/v2/mirror?last=1" | sed 's/[^0-9]//g')
[ -n "$LAST" ] || { echo "no ?last answer from $B" >&2; exit 1; }
date -u +%FT%TZ > "$OUT"
export B
seq 0 "$LAST" | xargs -P 8 -I{} sh -c 'curl -s -o /dev/null -w "{} %{http_code} %{size_download} %header{x-vercel-cache}\n" "$B/api/v2/mirror?epoch={}"' >> "$OUT"
# ranges: <from>-<to> for every complete 256, then every complete 16 from the end of the last complete 256
FULL=$(( (LAST + 1) / 256 * 256 ))
{
  [ "$FULL" -gt 0 ] && seq 0 256 $(( FULL - 256 )) | awk '{print $1 "-" $1 + 255}'
  [ $(( (LAST + 1) / 16 * 16 )) -gt "$FULL" ] && seq "$FULL" 16 $(( (LAST + 1) / 16 * 16 - 16 )) | awk '{print $1 "-" $1 + 15}'
} | xargs -P 4 -I{} sh -c 'curl -s -o /dev/null -w "range {} %{http_code} %{size_download} %header{x-vercel-cache}\n" "$B/api/v2/mirror?range={}"' >> "$OUT"
date -u +%FT%TZ >> "$OUT"
awk 'NF==4&&$1!="range"{n++; if($2!=200)bad++; if($3>m)m=$3; c[$4]++} END{printf "windows %d non200 %d max %d", n, bad+0, m; for(k in c) printf " %s=%d", k, c[k]; print ""}' "$OUT"
awk '$1=="range"&&NF>=4{n++; if($3!=200)bad++; if($4>m)m=$4; c[$5]++} END{printf "ranges %d non200 %d max %d", n, bad+0, m; for(k in c) printf " %s=%d", k, c[k]; print ""}' "$OUT"
