#!/bin/sh
# The relayer's onion service, tested end to end through a Tor client (tor-2026-10-10).
#   ops/styx-tor-gateway/test-onion.sh <onion host> [socks host:port] [N]
# Every call goes through the SOCKS proxy with socks5h (the .onion is resolved by Tor, never by a local DNS). Default
# SOCKS 127.0.0.1:9050 (a Tor daemon or the Tor Expert Bundle), N = 10 reads per method. Prints one TSV line per call
# (name, HTTP status, seconds, bytes), then the read-path stats and a PASS/FAIL line; exit 1 on any failed check.
# Read-only on the relayer: reads, the shared PoW challenge, the mirror, the submitter key, the OHTTP key config,
# the status of an unknown job, and (v1-route 2026-12-03) the envelope service's PoW challenge, last mirror window and
# relay key; the oversize POSTs are refused by the gateway itself (413) before any upstream call.
set -u
ONION=${1:?usage: test-onion.sh <onion host> [socks host:port] [N]}
SOCKS=${2:-127.0.0.1:9050}
N=${3:-10}
ONION=${ONION#http://}; ONION=${ONION%%/*}
case "$ONION" in *.onion) ;; *) echo "not an onion host: $ONION" >&2; exit 2 ;; esac
BASE="http://$ONION"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
FAIL=0

# call <name> <expected status> <curl args...>; the body lands in $TMP/<name>
call() {
  name=$1; want=$2; shift 2
  out=$(curl -s --socks5-hostname "$SOCKS" --max-time 90 -o "$TMP/$name" -w '%{http_code} %{time_total} %{size_download}' "$@" 2>/dev/null) || true
  [ -n "$out" ] || out="000 0 0"
  set -- $out
  ok=PASS; [ "$1" = "$want" ] || { ok=FAIL; FAIL=1; }
  printf '%s\t%s\t%s\t%s\t%s\n' "$name" "$1" "$2" "$3" "$ok"
  echo "$2" > "$TMP/$name.t"
}
rpc() { printf '{"jsonrpc":"2.0","id":1,"method":"%s"}' "$1"; }

printf 'name\tstatus\tseconds\tbytes\tcheck\n'
# the first call pays the descriptor fetch and the rendezvous; it is not counted in the read stats
call first-getHealth 200 -X POST -H 'content-type: application/json' --data "$(rpc getHealth)" "$BASE/api/v2/read"
for m in getHealth getSlot; do
  i=1
  while [ "$i" -le "$N" ]; do
    call "read-$m-$i" 200 -X POST -H 'content-type: application/json' --data "$(rpc $m)" "$BASE/api/v2/read"
    i=$((i + 1))
  done
done
grep -q '"result"' "$TMP/read-getSlot-1" || { echo "getSlot: no result" >&2; FAIL=1; }

call pow 200 "$BASE/api/v2/pow"
grep -q '"challenge"' "$TMP/pow" || { echo "pow: no challenge" >&2; FAIL=1; }
call mirror-last 200 "$BASE/api/v2/mirror?last=1"
EPOCH=$(sed -n 's/.*"epoch":"\{0,1\}\([0-9][0-9]*\).*/\1/p' "$TMP/mirror-last")
if [ -n "$EPOCH" ]; then call mirror-window 200 "$BASE/api/v2/mirror?epoch=$EPOCH"; else echo "mirror: no epoch" >&2; FAIL=1; fi
call relay-key 200 "$BASE/api/v2/relay"
[ "$(wc -c < "$TMP/relay-key" | tr -d ' ')" = 32 ] || { echo "relay key: not 32 bytes" >&2; FAIL=1; }
call ohttp-keys 200 "$BASE/api/v2/ohttp-keys"
call status-unknown 200 "$BASE/api/v2/status?id=00000000000000000000000000000000"
# the CORS preflight the app's cross-origin calls need under Tor Browser (answered by the gateway)
H=$(curl -s --socks5-hostname "$SOCKS" --max-time 60 -o "$TMP/h" -D - -X OPTIONS -H 'Origin: https://styx.cash' \
  -H 'Access-Control-Request-Method: POST' -H 'Access-Control-Request-Headers: content-type, x-styx-pow' "$BASE/api/v2/relay" 2>/dev/null | tr -d '\r')
if echo "$H" | grep -q '^HTTP/1.1 204' && echo "$H" | grep -qi '^access-control-allow-origin: https://styx.cash$' \
  && echo "$H" | grep -qi '^access-control-allow-headers:.*x-styx-pow'; then printf 'cors-preflight\t204\t-\t0\tPASS\n'
else printf 'cors-preflight\t-\t-\t0\tFAIL\n'; FAIL=1; fi
H=$(curl -s --socks5-hostname "$SOCKS" --max-time 60 -o "$TMP/h" -D - -H 'Origin: https://evil.example' "$BASE/api/v2/pow" 2>/dev/null | tr -d '\r')
if echo "$H" | grep -qi '^access-control-allow-origin'; then printf 'cors-other-origin\t-\t-\t0\tFAIL\n'; FAIL=1
else printf 'cors-other-origin\tnone\t-\t0\tPASS\n'; fi
# v1-route 2026-12-03: the envelope service through the same gateway (the site forwards it to the envelope relay):
# its shared PoW challenge, the mirror's last window, the relay key, the preflight of a sealed POST; nothing else
call env-pow 200 "$BASE/envelope-service/api/v2/pow"
grep -q '"challenge"' "$TMP/env-pow" || { echo "envelope pow: no challenge" >&2; FAIL=1; }
call env-mirror-last 200 "$BASE/envelope-service/api/v2/mirror?last=1"
grep -q '"epoch"' "$TMP/env-mirror-last" || { echo "envelope mirror: no epoch" >&2; FAIL=1; }
call env-relay-key 200 "$BASE/envelope-service/api/v2/relay"
[ "$(wc -c < "$TMP/env-relay-key" | tr -d ' ')" = 32 ] || { echo "envelope relay key: not 32 bytes" >&2; FAIL=1; }
H=$(curl -s --socks5-hostname "$SOCKS" --max-time 60 -o "$TMP/h" -D - -X OPTIONS -H 'Origin: https://styx.cash' \
  -H 'Access-Control-Request-Method: POST' -H 'Access-Control-Request-Headers: content-type, x-styx-pow' "$BASE/envelope-service/api/v2/ohttp" 2>/dev/null | tr -d '\r')
if echo "$H" | grep -q '^HTTP/1.1 204' && echo "$H" | grep -qi '^access-control-allow-origin: https://styx.cash$' \
  && echo "$H" | grep -qi '^access-control-allow-headers:.*x-styx-pow'; then printf 'env-cors-preflight\t204\t-\t0\tPASS\n'
else printf 'env-cors-preflight\t-\t-\t0\tFAIL\n'; FAIL=1; fi
call env-outside-sweep 404 "$BASE/envelope-service/api/v2/sweep"
call env-outside-noslash 404 "$BASE/envelope-service/api/v2"
call env-outside-page 404 "$BASE/enveloppes"
# outside /api/v2/: 404 from the gateway, nothing forwarded
call outside-root 404 "$BASE/"
call outside-api 404 "$BASE/api/health"
call outside-v2-noslash 404 "$BASE/api/v2"
call outside-app 404 "$BASE/app"
# a body over the gateway's 256 KB limit: refused at the gateway (413)
head -c 300000 /dev/zero > "$TMP/big.bin"
call oversize-post 413 -X POST -H 'content-type: application/octet-stream' --data-binary @- "$BASE/api/v2/relay" < "$TMP/big.bin"
call env-oversize-post 413 -X POST -H 'content-type: message/ohttp-req' --data-binary @- "$BASE/envelope-service/api/v2/ohttp" < "$TMP/big.bin"

for m in getHealth getSlot; do
  cat "$TMP"/read-$m-*.t | sort -n | awk -v m="$m" '{ a[NR] = $1 } END {
    p90 = int((NR * 9 + 9) / 10); if (p90 > NR) p90 = NR
    med = (NR % 2) ? a[(NR + 1) / 2] : (a[NR / 2] + a[NR / 2 + 1]) / 2
    printf "stats\tread-%s\tn=%d\tmedian=%.3fs\tp90=%.3fs\tmax=%.3fs\n", m, NR, med, a[p90], a[NR] }'
done
if [ "$FAIL" = 0 ]; then echo "RESULT PASS"; else echo "RESULT FAIL"; exit 1; fi
