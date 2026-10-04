#!/bin/sh
# nginx in the background, tor in the foreground (tini reaps both); the onion key lives on the Railway volume
# mounted at /var/lib/tor/styx so the .onion address stays the same across deploys
set -e
chown -R debian-tor:root /var/lib/tor && chmod 700 /var/lib/tor/styx
nginx
exec su -s /bin/sh debian-tor -c "tor -f /etc/tor/torrc"
