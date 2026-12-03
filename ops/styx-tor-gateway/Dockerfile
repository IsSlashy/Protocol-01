# styx-tor-gateway (WP10, founder points 10 (c), 26, 27, 28): a .onion address in front of the serverless relayer
# routes https://styx.cash/api/v2/*. Tor stays connected (an onion service cannot be woken by a request); the
# proxy forwards only /api/v2/ and the envelope service paths /envelope-service/api/v2/(mirror|pow|relay|ohttp)
# (v1-route 2026-12-03) and holds no key of ours. No inbound port: Tor dials out to its relays.
# Ubuntu 24.04: the torrc was checked with this tor build (0.4.9.11-0ubuntu0.24.04.1, tor --verify-config, WP10 log t02).
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends tor nginx-light ca-certificates tini \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /var/lib/tor/styx /run/nginx \
 && chown -R debian-tor:root /var/lib/tor && chmod 700 /var/lib/tor/styx
COPY torrc /etc/tor/torrc
COPY nginx.conf /etc/nginx/nginx.conf
COPY start.sh /start.sh
RUN chmod +x /start.sh && nginx -t && su -s /bin/sh debian-tor -c "tor --verify-config -f /etc/tor/torrc"
ENTRYPOINT ["/usr/bin/tini", "--", "/start.sh"]
