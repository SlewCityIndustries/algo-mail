#!/bin/sh
# Copyright (c) 2026 SlewCityIndustries
# Licensed under the MIT License. See LICENSE file in the project root.
#
# Run by the nginx image before nginx starts. Writes the sites from the template, puts a certificate in place for
# each host name (Let's Encrypt's from certbot, or a temporary self-signed one until then), and keeps checking
# once a minute for new certificates, reloading nginx when one arrives.
set -eu
set -f
HOST_RE='^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$'
LIVE=/etc/letsencrypt/live
OUT=/run/proxy

for name in WEB_HOST WEBMAIL_HOST MX_HOST; do
  eval "value=\${$name:-}"
  printf '%s\n' "$value" | grep -Eq "$HOST_RE" || { echo "$name must be a host name in lowercase, not \"$value\"" >&2; exit 1; }
done
HOSTS="$WEB_HOST $WEBMAIL_HOST $MX_HOST"

real_ip=""
for net in ${TRUSTED_PROXIES:-}; do
  printf '%s\n' "$net" | grep -Eq '^[0-9A-Fa-f:.]+(/[0-9]{1,3})?$' ||
    { echo "TRUSTED_PROXIES: \"$net\" is not an IP address or range" >&2; exit 1; }
  real_ip="${real_ip}set_real_ip_from $net; "
done

umask 077
mkdir -p "$OUT/certs"
sed -e "s|@WEB_HOST@|$WEB_HOST|g" -e "s|@WEBMAIL_HOST@|$WEBMAIL_HOST|g" -e "s|@MX_HOST@|$MX_HOST|g" \
    -e "s|@REAL_IP_FROM@|$real_ip|" /etc/nginx/algomail/sites.conf.template >"$OUT/sites.conf"
chmod 0644 "$OUT/sites.conf"

# Sets changed=1 when the certificate of $1 was replaced.
sync_one() {
  dir="$OUT/certs/$1"; src="$LIVE/$1"
  mkdir -p "$dir"
  if [ -s "$src/fullchain.pem" ] && [ -s "$src/privkey.pem" ]; then
    if ! cmp -s "$src/fullchain.pem" "$dir/fullchain.pem"; then
      cp "$src/privkey.pem" "$dir/.key" && cp "$src/fullchain.pem" "$dir/.chain" &&
        mv "$dir/.key" "$dir/privkey.pem" && mv "$dir/.chain" "$dir/fullchain.pem" || return 1
      echo "Using the Let's Encrypt certificate of $1"
      changed=1
    fi
  elif [ ! -s "$dir/fullchain.pem" ]; then
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 90 -subj "/CN=$1" \
      -addext "subjectAltName=DNS:$1" -keyout "$dir/privkey.pem" -out "$dir/fullchain.pem" 2>/dev/null || return 1
    echo "Using a temporary self-signed certificate for $1 until Let's Encrypt issues one"
    changed=1
  fi
}

changed=0
for host in $HOSTS; do sync_one "$host"; done

# Watches for new and renewed certificates. Lives on beside nginx, which this script's caller starts next.
(
  set +e
  trap 'exit 0' TERM INT
  while sleep 60; do
    changed=0
    for host in $HOSTS; do sync_one "$host" || echo "Could not copy the certificate of $host" >&2; done
    if [ "$changed" = 1 ]; then
      nginx -t -q && nginx -s reload && echo "Reloaded nginx with the new certificates"
    fi
  done
) &
