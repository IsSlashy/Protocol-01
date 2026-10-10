#!/bin/sh
# Local end-to-end run of the onion gateway (tor-2026-10-10), no production change:
#   ops/styx-tor-gateway/test/test-local.sh [logdir] [N]
# Builds the image, runs the gateway with a throwaway volume and a separate Tor client (the same image, its own
# options, SOCKS published on 127.0.0.1:19050 only), runs test-onion.sh over the onion against the real upstream,
# records docker stats at idle and under load, then restarts the gateway on the same key with the upstream pointed
# at a local echo server and checks which headers cross. Everything it starts is named styx-tor-test-* and removed
# at the end, the onion key volume included.
set -u
# Git Bash: docker gets container paths as written (dk) and bind mounts in the Windows form (pwd -W); curl keeps
# the path conversion it needs for its output files
dk() { MSYS_NO_PATHCONV=1 docker "$@"; }
D=$(cd "$(dirname "$0")/.." && pwd)
LOG=${1:-.}
N=${2:-10}
P=styx-tor-test
SOCKS=127.0.0.1:19050
mkdir -p "$LOG"
DW=$(cd "$D" && { pwd -W 2>/dev/null || pwd; })
LOGW=$(cd "$LOG" && { pwd -W 2>/dev/null || pwd; })
cleanup() {
  dk rm -f $P-gw $P-cl $P-echo >/dev/null 2>&1
  dk volume rm $P-key >/dev/null 2>&1
  dk network rm $P-net >/dev/null 2>&1
}
trap cleanup EXIT
cleanup

dk build -q -t styx-tor-gw:test "$DW" >/dev/null || exit 1
dk network create $P-net >/dev/null
dk volume create $P-key >/dev/null
dk run -d --name $P-gw --network $P-net -v $P-key:/var/lib/tor/styx styx-tor-gw:test >/dev/null
dk run -d --name $P-cl --network $P-net -p $SOCKS:9050 --entrypoint su styx-tor-gw:test -s /bin/sh debian-tor \
  -c "tor -f /dev/null --ignore-missing-torrc --SocksPort '0.0.0.0:9050' --SocksPolicy 'accept *' --DataDirectory /tmp/torc --Log 'notice stdout'" >/dev/null

t0=$(date +%s)
ONION=""
while [ -z "$ONION" ] && [ $(( $(date +%s) - t0 )) -lt 120 ]; do
  ONION=$(dk exec $P-gw cat /var/lib/tor/styx/hostname 2>/dev/null) || ONION=""
  [ -n "$ONION" ] || sleep 2
done
[ -n "$ONION" ] || { echo "no onion hostname after 120 s"; dk logs $P-gw | tail -20; exit 1; }
echo "hostname after $(( $(date +%s) - t0 )) s"
# wait until the onion answers through the client (bootstrap of both sides, descriptor published)
ok=""
while [ -z "$ok" ] && [ $(( $(date +%s) - t0 )) -lt 600 ]; do
  c=$(curl -s --socks5-hostname $SOCKS --max-time 60 -o /dev/null -w '%{http_code}' "http://$ONION/" 2>/dev/null) || c=000
  [ "$c" = 404 ] && ok=1 || sleep 5
done
[ -n "$ok" ] || { echo "onion not reachable after 600 s"; dk logs $P-gw | tail -20; dk logs $P-cl | tail -20; exit 1; }
echo "onion reachable after $(( $(date +%s) - t0 )) s"
dk logs $P-gw > "$LOG/gw-boot.log" 2>&1

sleep 20
dk stats --no-stream --format '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}' $P-gw > "$LOG/stats-idle.tsv"
( while :; do dk stats --no-stream --format '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}' $P-gw; done ) > "$LOG/stats-load.tsv" 2>/dev/null &
SP=$!
sh "$D/test-onion.sh" "$ONION" $SOCKS "$N" > "$LOG/onion-upstream.tsv"
R1=$?
kill $SP 2>/dev/null; wait $SP 2>/dev/null

# the header check: the same gateway key and config, the upstream swapped for the echo server
dk run -d --name $P-echo --network $P-net -v "$DW/test/echo.py:/echo.py:ro" python:3.12-alpine python -I /echo.py >/dev/null
sed 's#proxy_pass https://$upstream;#proxy_pass http://'$P'-echo:8081;#' "$D/nginx.conf" > "$LOG/nginx-echo.conf"
dk rm -f $P-gw >/dev/null
dk run -d --name $P-gw --network $P-net -v $P-key:/var/lib/tor/styx -v "$LOGW/nginx-echo.conf:/etc/nginx/nginx.conf:ro" styx-tor-gw:test >/dev/null
t1=$(date +%s); E=""
while [ -z "$E" ] && [ $(( $(date +%s) - t1 )) -lt 600 ]; do
  E=$(curl -s --socks5-hostname $SOCKS --max-time 60 -X POST \
    -H 'X-Forwarded-For: 203.0.113.7' -H 'X-Real-IP: 203.0.113.7' -H 'Forwarded: for=203.0.113.7' \
    -H 'True-Client-IP: 203.0.113.7' -H 'CF-Connecting-IP: 203.0.113.7' -H 'X-Client-IP: 203.0.113.7' \
    -H 'X-Cluster-Client-IP: 203.0.113.7' -H 'Client-IP: 203.0.113.7' -H 'Via: 1.1 203.0.113.7' \
    -H 'X-Forwarded-Host: 203.0.113.7' -H 'Referer: https://styx.cash/claim/secret' -H 'Cookie: a=b' \
    -H 'Origin: https://styx.cash' -H 'content-type: application/octet-stream' -H 'x-styx-pow: 1.abc' \
    --data-binary 'x' -D "$LOG/echo-reply-headers.txt" "http://$ONION/api/v2/relay" 2>/dev/null) || E=""
  [ -n "$E" ] || sleep 5
done
printf '%s\n' "$E" > "$LOG/echo-upstream-saw.txt"
R2=0
if [ -z "$E" ]; then echo "echo: no answer"; R2=1; fi
if grep -qiE '203\.0\.113|172\.|127\.0\.0\.1|^(x-forwarded|x-real-ip|forwarded|true-client|cf-connecting|x-client-ip|x-cluster|client-ip|via|referer|cookie|origin):' "$LOG/echo-upstream-saw.txt"; then
  echo "echo: a client header crossed"; R2=1
fi
grep -qi '^x-styx-pow: 1.abc' "$LOG/echo-upstream-saw.txt" || { echo "echo: the pow header did not cross"; R2=1; }
grep -qi '^host: styx.cash' "$LOG/echo-upstream-saw.txt" || { echo "echo: Host is not styx.cash"; R2=1; }
grep -qi '^set-cookie' "$LOG/echo-reply-headers.txt" && { echo "echo: Set-Cookie reached the client"; R2=1; }
# what the gateway itself wrote: no access log, and the error log carries no address
dk exec $P-gw sh -c 'ls -la /var/log/nginx/ 2>/dev/null; find / -xdev -newer /start.sh -type f -path "*nginx*" 2>/dev/null | grep -v ^/proc' > "$LOG/gw-files.txt" 2>&1
dk logs $P-gw > "$LOG/gw-echo-run.log" 2>&1
echo "upstream run: $R1, header check: $R2"
[ "$R1" = 0 ] && [ "$R2" = 0 ]
