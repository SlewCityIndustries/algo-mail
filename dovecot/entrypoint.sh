#!/bin/sh
# Copyright (c) 2026 SlewCityIndustries
# Licensed under the MIT License. See LICENSE file in the project root.
# Prepares the certificate and the private part of the settings, then runs Dovecot in the foreground.
set -eu
: "${MX_HOST:?}" "${WEBMAIL_SUBNET:?}" "${MAILER_IP:?}"
umask 077
local=/run/dovecot-local; tls=$local/tls
mkdir -p "$tls"

install_cert() {
  if [ -s /certs/fullchain.pem ] && [ -s /certs/privkey.pem ]; then
    cp /certs/privkey.pem "$tls/key.pem"; cp /certs/fullchain.pem "$tls/cert.pem"
  elif [ ! -s "$tls/cert.pem" ]; then
    echo "No certificate yet; using a self-signed one until it arrives"
    openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj "/CN=$MX_HOST" -keyout "$tls/key.pem" -out "$tls/cert.pem" 2>/dev/null
  fi
}
install_cert

cat >"$local/local.conf" <<CONF
pgsql db {
  parameters {
    dbname = algomail
    user = algomail_dovecot
    password = $(cat /run/secrets/db_dovecot_password)
  }
}
# The webmail signs in for everybody from one address and limits wrong passwords itself. Without this line, one
# attacker there would slow down all its users.
login_trusted_networks = $WEBMAIL_SUBNET
CONF

# Redirects from filter rules go to the mailer (server/src/redirect.ts), which accepts them only from this container.
# Dovecot 2.4.6 renamed the setting.
renamed=$(dovecot --version | awk '{ split($1, v, "."); print (v[1] * 1000000 + v[2] * 1000 + v[3] >= 2004006) ? 1 : 0 }')
if [ "$renamed" = 1 ]; then
  printf 'mail_submit {\n  smtp_client_host = %s\n  smtp_client_port = 2527\n}\n' "$MAILER_IP" >>"$local/local.conf"
else
  echo "submission_host = $MAILER_IP:2527" >>"$local/local.conf"
fi

query() { PGPASSWORD="$(cat /run/secrets/db_dovecot_password)" psql -h db -U algomail_dovecot -d algomail -Atq -c "$1"; }
# Take over renewed certificates, and remove the mailboxes of deleted users.
(
  while sleep 300; do
    if [ -s /certs/fullchain.pem ] && ! cmp -s /certs/fullchain.pem "$tls/cert.pem"; then install_cert && doveadm reload; fi
    query 'SELECT id FROM deleted_mailboxes' 2>/dev/null | grep -E '^[0-9a-f-]{36}$' | while read -r id; do
      [ ! -d "/srv/mail/$id" ] || { rm -rf "/srv/mail/$id" && echo "Removed the mailbox of deleted user $id"; }
    done
  done
) &
exec dovecot -F
