#!/bin/sh
# nginx in the background, tor in the foreground (tini reaps both); the onion key lives on the Railway volume
# mounted at /var/lib/tor/styx so the .onion address stays the same across deploys
set -e
chown -R debian-tor:root /var/lib/tor && chmod 700 /var/lib/tor/styx
nginx
# the public .onion address in the deploy log once Tor has written it (the address only, never the key)
( while [ ! -s /var/lib/tor/styx/hostname ]; do sleep 1; done; echo "onion address: $(cat /var/lib/tor/styx/hostname)" ) &
exec su -s /bin/sh debian-tor -c "tor -f /etc/tor/torrc"
