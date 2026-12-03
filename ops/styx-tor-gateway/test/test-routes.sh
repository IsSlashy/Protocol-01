#!/bin/sh
# The gateway's routing rules, run locally with no Tor, no Docker and no production call (v1-route 2026-12-03):
#   NGINX_BIN=<nginx binary> ops/styx-tor-gateway/test/test-routes.sh [logdir]   (not NGINX: nginx reads that one)
# Runs the real nginx.conf with test-only substitutions (the upstream is the local echo server, the listen port, the
# pid, error log and temp paths of a non-root run, no `user`), then checks over plain HTTP on 127.0.0.1 what the onion
# service would get on its port 80: the classic /api/v2/ forwarding, the envelope service paths, the CORS answers, the
# header stripping, the body limit, the 404 of everything else. Also checks that the classic configuration is byte for
# byte the one before the envelope paths (a pinned SHA-256). One line per check; exit 1 on a failure.
# Use the nginx of the gateway image (Ubuntu 24.04 package nginx 1.24.0-2ubuntu7.x); needs python3, curl, sha256sum.
set -u
D=$(cd "$(dirname "$0")/.." && pwd)
NGINX_BIN=${NGINX_BIN:-$(command -v nginx || true)}
[ -n "$NGINX_BIN" ] && [ -x "$NGINX_BIN" ] || { echo "no nginx binary (set NGINX_BIN)"; exit 2; }
LOG=${1:-}
TMP=$(mktemp -d)
GW=127.0.0.1:18080
UP=127.0.0.1:18081
FAIL=0
EP=""
cleanup() {
  [ -s "$TMP/nginx.pid" ] && kill "$(cat "$TMP/nginx.pid")" 2>/dev/null
  [ -n "$EP" ] && kill "$EP" 2>/dev/null
  if [ -n "$LOG" ]; then mkdir -p "$LOG" && cp "$TMP"/*.log "$TMP"/*.conf "$LOG"/ 2>/dev/null; fi
  rm -rf "$TMP"
}
trap cleanup EXIT
pass() { printf 'PASS\t%s\n' "$1"; }
fail() { printf 'FAIL\t%s\n' "$1"; FAIL=1; }
check() { if [ "$2" = "$3" ]; then pass "$1 ($2)"; else fail "$1 (got $2, want $3)"; fi; }
hdr() { tr -d '\r' < "$TMP/head.out"; }

# 1. the classic configuration is unchanged: everything from `user` on, minus the envelope block, as before
CLASSIC_SHA=43bd518122901ce930abb35743a69a7876fa7020d23e6af213464fd9a964c186
got=$(sed -n '/^user www-data;$/,$p' "$D/nginx.conf" | awk '/^    # v1-route 2026-12-03/{skip=1} skip&&/^    }$/{skip=0; next} !skip' | sha256sum | cut -d' ' -f1)
check "classic config bytes" "$got" "$CLASSIC_SHA"
# the envelope block forwards under the classic block's rule, line for line (comments and blank lines aside)
body() { awk -v start="$1" '$0 ~ start {on=1; next} on && /^    }$/ {exit} on' "$D/nginx.conf" | grep -v '^ *#' | grep -v '^ *$'; }
a=$(body '^    location /api/v2/ [{]$' | sha256sum | cut -d' ' -f1)
b=$(body '^    location ~ \\^/envelope-service/api/v2/' | sha256sum | cut -d' ' -f1)
if [ "$a" = "$b" ] && [ "$(body '^    location /api/v2/ [{]$' | wc -l)" -gt 30 ]; then pass "envelope block = classic rule"; else fail "envelope block = classic rule"; fi

# 2. the real config with the test substitutions
sed -e 's#proxy_pass https://$upstream;#proxy_pass http://'"$UP"';#' -e 's#listen 127.0.0.1:8080;#listen '"$GW"';#' \
  -e "s#^pid .*#pid $TMP/nginx.pid;#" -e 's#^user www-data;##' -e "s#^error_log .*#error_log $TMP/error.log warn;#" \
  -e "s#^http {#http {\\n  client_body_temp_path $TMP/body; proxy_temp_path $TMP/proxy; fastcgi_temp_path $TMP/fcgi; uwsgi_temp_path $TMP/uwsgi; scgi_temp_path $TMP/scgi;#" \
  "$D/nginx.conf" > "$TMP/nginx-test.conf"
check "proxy_pass lines substituted" "$(grep -c "proxy_pass http://$UP;" "$TMP/nginx-test.conf")" 2
python3 -I "$D/test/echo.py" 127.0.0.1 18081 &
EP=$!
if "$NGINX_BIN" -p "$TMP/" -e "$TMP/error.log" -c "$TMP/nginx-test.conf" -t > "$TMP/nginx-t.log" 2>&1; then pass "nginx -t (test copy)"
else fail "nginx -t (test copy)"; cat "$TMP/nginx-t.log"; exit 1; fi
"$NGINX_BIN" -p "$TMP/" -e "$TMP/error.log" -c "$TMP/nginx-test.conf" || { fail "nginx start"; exit 1; }
i=0
while [ "$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' "http://$UP/" 2>/dev/null)" != 200 ] && [ $i -lt 50 ]; do sleep 0.2; i=$((i + 1)); done

# status <path> [curl args]: the HTTP status at the gateway (body and headers kept in $TMP)
status() { p=$1; shift; curl -s --max-time 20 --path-as-is -o "$TMP/body.out" -D "$TMP/head.out" -w '%{http_code}' "$@" "http://$GW$p" 2>/dev/null; }
# forwards <name> <method> <path> [curl args]: 200, and the echo saw exactly this request line with Host styx.cash
forwards() {
  name=$1; m=$2; p=$3; shift 3
  s=$(status "$p" -X "$m" "$@")
  if [ "$s" = 200 ] && [ "$(head -n 1 "$TMP/body.out")" = "$m $p" ] && grep -qi '^host: styx.cash' "$TMP/body.out"; then pass "$name forwarded as $m $p"
  else fail "$name forwarded as $m $p (status $s, echo saw: $(head -n 1 "$TMP/body.out" 2>/dev/null))"; fi
}

# 3. the classic paths, as before
forwards classic-read POST /api/v2/read -H 'content-type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"getHealth"}'
forwards classic-ohttp-read POST /api/v2/ohttp-read -H 'content-type: message/ohttp-req' --data-binary x
forwards classic-pow GET /api/v2/pow
forwards classic-mirror GET '/api/v2/mirror?last=1'
check "classic /api/v2" "$(status /api/v2)" 404
check "classic /api/health" "$(status /api/health)" 404

# 4. the envelope service: its four paths, nothing else
forwards env-mirror-last GET '/envelope-service/api/v2/mirror?last=1'
forwards env-mirror-range GET '/envelope-service/api/v2/mirror?range=0-15'
forwards env-pow GET /envelope-service/api/v2/pow
forwards env-relay GET /envelope-service/api/v2/relay
forwards env-ohttp POST /envelope-service/api/v2/ohttp -H 'content-type: message/ohttp-req' --data-binary x
for p in /envelope-service /envelope-service/ /envelope-service/api /envelope-service/api/v2 /envelope-service/api/v2/ \
  /envelope-service/api/v2/sweep /envelope-service/api/v2/migrate /envelope-service/api/v2/status /envelope-service/api/v2/read \
  /envelope-service/api/v2/ohttp-read /envelope-service/api/v2/ohttp-keys /envelope-service/api/v2/ohttpx /envelope-service/api/v2/mirror/ \
  /envelope-service/api/v2/pow/x /envelope-service/api/v1/relay /envelope-service/api/v2/pow/../sweep /envelope-service/api/v2/../../../app \
  /Envelope-service/api/v2/pow /xenvelope-service/api/v2/pow /enveloppes /app /claim /; do
  check "outside $p" "$(status "$p")" 404
done

# 5. what crosses: no client header goes upstream; the pow solution and the body type do; Host is the site's
s=$(status /envelope-service/api/v2/ohttp -X POST -H 'X-Forwarded-For: 203.0.113.7' -H 'X-Real-IP: 203.0.113.7' \
  -H 'Forwarded: for=203.0.113.7' -H 'True-Client-IP: 203.0.113.7' -H 'CF-Connecting-IP: 203.0.113.7' -H 'X-Client-IP: 203.0.113.7' \
  -H 'X-Cluster-Client-IP: 203.0.113.7' -H 'Client-IP: 203.0.113.7' -H 'Via: 1.1 203.0.113.7' -H 'X-Forwarded-Host: 203.0.113.7' \
  -H 'X-Forwarded-Proto: http' -H 'X-Forwarded-Port: 80' -H 'Referer: https://styx.cash/app?wallet=phantom' -H 'Cookie: a=b' \
  -H 'Origin: https://styx.cash' -H 'content-type: message/ohttp-req' -H 'x-styx-pow: 1.abc' --data-binary x)
cp "$TMP/body.out" "$TMP/env-upstream-saw.log"
cp "$TMP/head.out" "$TMP/env-reply-headers.log"
check "env ohttp with client headers" "$s" 200
if grep -qiE '203\.0\.113|127\.0\.0\.1|^(x-forwarded|x-real-ip|forwarded|true-client|cf-connecting|x-client-ip|x-cluster|client-ip|via|referer|cookie|origin):' "$TMP/body.out"; then
  fail "a client header crossed"
else pass "no client header crossed"; fi
if grep -qi '^x-styx-pow: 1.abc' "$TMP/body.out"; then pass "pow header crossed"; else fail "pow header crossed"; fi
if grep -qi '^content-type: message/ohttp-req' "$TMP/body.out"; then pass "content type crossed"; else fail "content type crossed"; fi
if hdr | grep -qi '^set-cookie'; then fail "Set-Cookie reached the client"; else pass "no Set-Cookie to the client"; fi
if hdr | grep -qi '^access-control-allow-origin: https://styx.cash$'; then pass "CORS answer for styx.cash"; else fail "CORS answer for styx.cash"; fi
check "one CORS header (the upstream's hidden)" "$(hdr | grep -ci '^access-control-allow-origin')" 1

# 6. CORS: the preflight Tor Browser sends before a sealed POST, answered by the gateway itself; none for other origins
s=$(status /envelope-service/api/v2/ohttp -X OPTIONS -H 'Origin: https://styx.cash' -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type, x-styx-pow')
check "env preflight status" "$s" 204
if hdr | grep -qi '^access-control-allow-origin: https://styx.cash$' && hdr | grep -qi '^access-control-allow-headers: content-type, x-styx-pow$' \
  && hdr | grep -qi '^access-control-allow-methods: GET, POST$'; then pass "env preflight headers"; else fail "env preflight headers"; fi
for o in https://www.styx.cash https://protocol-01.dev; do
  status /envelope-service/api/v2/pow -H "Origin: $o" > /dev/null
  if hdr | grep -qi "^access-control-allow-origin: $o\$"; then pass "CORS for $o"; else fail "CORS for $o"; fi
done
for o in https://evil.example http://styx.cash https://styx.cash.evil.example null; do
  status /envelope-service/api/v2/pow -H "Origin: $o" > /dev/null
  if hdr | grep -qi '^access-control-allow-origin'; then fail "no CORS for $o"; else pass "no CORS for $o"; fi
  status /envelope-service/api/v2/ohttp -X OPTIONS -H "Origin: $o" -H 'Access-Control-Request-Method: POST' > /dev/null
  if hdr | grep -qi '^access-control-allow-origin'; then fail "no preflight CORS for $o"; else pass "no preflight CORS for $o"; fi
done

# 7. the body limit (client_max_body_size 256k): a sealed envelope submission fits (apps/web envelopeTorRoute test),
# one byte more than 256 KiB is refused at the gateway
head -c 262144 /dev/zero > "$TMP/max.bin"
head -c 262145 /dev/zero > "$TMP/over.bin"
check "env POST 256 KiB" "$(status /envelope-service/api/v2/ohttp -X POST -H 'content-type: message/ohttp-req' --data-binary @"$TMP/max.bin")" 200
check "env POST 256 KiB + 1" "$(status /envelope-service/api/v2/ohttp -X POST -H 'content-type: message/ohttp-req' --data-binary @"$TMP/over.bin")" 413

# 8. nothing logged per request (access_log off): no access log; the error log (warn and up, a 413 for one) sees only
# Tor's 127.0.0.1 as client under Tor and never a header value a client sent (the forwarded-for values of check 5)
if grep -qiE '203\.0\.113|wallet=phantom|a=b|1\.abc' "$TMP/error.log" 2>/dev/null; then fail "error log holds a client header"; else pass "error log holds no client header"; fi
if ls "$TMP"/*access* > /dev/null 2>&1; then fail "an access log exists"; else pass "no access log"; fi

if [ "$FAIL" = 0 ]; then echo "RESULT PASS"; else echo "RESULT FAIL"; exit 1; fi
