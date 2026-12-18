#!/bin/sh
# Copyright (c) 2026 SlewCityIndustries
# Licensed under the MIT License. See LICENSE file in the project root.
#
# Keeps /certs equal to the current certificate of $CERT_NAME (the MX host), found in /src.
# /src is Caddy's data folder, or the folder named by CERT_SOURCE (for example /etc/letsencrypt) with
# CERT_FILE and KEY_FILE as paths inside it.
set -u
umask 077
trap 'exit 0' TERM INT
find_files() {
  if [ -n "${CERT_FILE:-}" ]; then
    chain="/src/$CERT_FILE"; key="/src/${KEY_FILE:-}"
  else
    # Caddy keeps <host>/<host>.crt (the full chain) and <host>.key under certificates/<issuer>/.
    chain="$(find /src/caddy/certificates -type f -path "*/$CERT_NAME/$CERT_NAME.crt" 2>/dev/null | head -1)"
    key="${chain%.crt}.key"
  fi
}
warned=""
while :; do
  find_files
  if [ -n "$chain" ] && [ -s "$chain" ] && [ -s "$key" ]; then
    if ! cmp -s "$chain" /certs/fullchain.pem; then
      # Key first, certificate last: Postfix and Dovecot reload when the certificate changes, and the key must match by then.
      cp "$key" /certs/.key && mv /certs/.key /certs/privkey.pem &&
        cp "$chain" /certs/.chain && mv /certs/.chain /certs/fullchain.pem &&
        echo "Copied the certificate of $CERT_NAME"
    fi
  elif [ -z "$warned" ]; then
    echo "Waiting for a certificate of $CERT_NAME"; warned=1
  fi
  sleep 60 & wait $!
done
