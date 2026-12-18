#!/bin/sh
# Copyright (c) 2026 SlewCityIndustries
# Licensed under the MIT License. See LICENSE file in the project root.
#
# Runs in the certbot container. Gets a Let's Encrypt certificate for each of the three host names over HTTP
# (the proxy serves /var/www/acme on port 80), and renews them when they have less than 30 days left.
# The proxy and certsync notice new certificates by themselves within a minute.
set -u
set -f
trap 'exit 0' TERM INT
HOSTS="$WEB_HOST $WEBMAIL_HOST $MX_HOST"
if [ -n "${ACME_EMAIL:-}" ]; then account="--email $ACME_EMAIL --no-eff-email"; else account="--register-unsafely-without-email"; fi
# Let's Encrypt allows 5 failed checks per name per hour: start at 15 minutes and back off to 6 hours.
retry=900

nap() { sleep "$1" & wait $!; }

while :; do
  missing=0
  for host in $HOSTS; do
    [ -s "/etc/letsencrypt/live/$host/fullchain.pem" ] && continue
    echo "Asking Let's Encrypt for a certificate for $host"
    # shellcheck disable=SC2086
    if certbot certonly --non-interactive --agree-tos $account --webroot -w /var/www/acme \
         --cert-name "$host" -d "$host" --key-type ecdsa; then
      echo "Got the certificate for $host"
    else
      missing=1
      echo "No certificate for $host yet. Its A record must point to this server and port 80 must be open." \
           "Trying again in $((retry / 60)) minutes."
    fi
  done
  certbot renew --quiet --no-random-sleep-on-renew || echo "Renewal failed; trying again later."
  if [ "$missing" = 1 ]; then
    nap "$retry"
    retry=$((retry * 2)); [ "$retry" -le 21600 ] || retry=21600
  else
    retry=900
    nap 43200
  fi
done
