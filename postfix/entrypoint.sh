#!/bin/sh
# Copyright (c) 2026 SlewCityIndustries
# Licensed under the MIT License. See LICENSE file in the project root.
# Writes main.cf from the environment, then runs Postfix in the foreground.
set -eu
: "${MAIL_DOMAIN:?}" "${MX_HOST:?}" "${MAILER_IP:?}"

tls=/etc/postfix/tls
mkdir -p "$tls"
install_cert() {
  if [ -s /certs/fullchain.pem ] && [ -s /certs/privkey.pem ]; then
    install -m 0600 /certs/privkey.pem "$tls/key.pem"
    install -m 0644 /certs/fullchain.pem "$tls/cert.pem"
  elif [ ! -s "$tls/cert.pem" ]; then
    echo "No certificate yet; using a self-signed one until it arrives"
    openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj "/CN=$MX_HOST" -keyout "$tls/key.pem" -out "$tls/cert.pem" 2>/dev/null
    chmod 600 "$tls/key.pem"
  fi
}
install_cert

# Other mail servers get TLS when they offer it. A relay host gets our password, so there it is a must.
outgoing_tls=may
[ -z "${RELAYHOST:-}" ] || outgoing_tls=encrypt

dnsbl=""
for site in $DNSBL_SITES; do dnsbl="$dnsbl reject_rbl_client $site,"; done

cat >/etc/postfix/main.cf <<CONF
compatibility_level = 3.11
maillog_file = /dev/stdout
myhostname = $MX_HOST
mydomain = $MAIL_DOMAIN
myorigin = \$mydomain
smtpd_banner = \$myhostname ESMTP
biff = no
inet_interfaces = all
inet_protocols = ipv4

# This server has no local users. Everything for the domain goes to the mailer, everything else is refused.
mydestination =
local_recipient_maps =
local_transport = error:local delivery is disabled
alias_maps =
alias_database =
# Deliberately only loopback: no network is trusted on port 25. Docker may show outside clients under the
# bridge's address, so trusting Docker networks here would make an open relay.
mynetworks = 127.0.0.0/8
mailer_address = $MAILER_IP/32
relay_domains = \$mydomain
relay_recipient_maps =
relay_transport = algomail:[$MAILER_IP]:2525
algomail_destination_recipient_limit = 1
transport_maps =

smtpd_relay_restrictions = reject_unauth_destination
smtpd_helo_required = yes
smtpd_delay_reject = yes
smtpd_client_restrictions =${dnsbl:+$dnsbl} permit
smtpd_helo_restrictions = reject_invalid_helo_hostname, reject_non_fqdn_helo_hostname, permit
smtpd_sender_restrictions = reject_non_fqdn_sender, reject_unknown_sender_domain, permit
# The mailer answers for each recipient: unknown mailbox, rate limit, or fine. If it is down, senders are told to retry.
smtpd_recipient_restrictions = reject_non_fqdn_recipient, reject_unauth_destination, check_policy_service inet:$MAILER_IP:10040, permit
smtpd_data_restrictions = reject_unauth_pipelining, permit
smtpd_policy_service_default_action = DEFER_IF_PERMIT 4.3.0 Temporary failure, try again later
disable_vrfy_command = yes
strict_rfc821_envelopes = yes
smtputf8_enable = no
smtpd_forbid_bare_newline = normalize
smtpd_forbid_unauth_pipelining = yes

# Users' own mail, on ports 465, 587 and, for the webmail, 10587 (master.cf). Only after signing in; Dovecot checks
# the password. The policy service then checks that the sender address belongs to the login.
smtpd_sasl_type = dovecot
smtpd_sasl_path = inet:dovecot:12345
smtpd_tls_auth_only = yes
user_relay = permit_sasl_authenticated, reject
user_recipient = reject_non_fqdn_recipient, check_policy_service inet:$MAILER_IP:10040, permit_sasl_authenticated, reject
# The mailer takes the message while the user's program is still connected, so a refusal is shown at once.
user_filter = $MAILER_IP:2526
smtpd_client_auth_rate_limit = 20
# Tell users when their mail is late.
delay_warning_time = 4h

# Limits per client address
smtpd_client_connection_count_limit = 10
smtpd_client_connection_rate_limit = 60
smtpd_client_message_rate_limit = 120
smtpd_client_recipient_rate_limit = 200
smtpd_error_sleep_time = 2s
smtpd_soft_error_limit = 5
smtpd_hard_error_limit = 10
smtpd_recipient_limit = 50
smtpd_timeout = 60s
message_size_limit = $MAX_MESSAGE_BYTES
mailbox_size_limit = 0

# TLS. "may" in both directions: refusing plain SMTP on port 25 would lose mail.
smtpd_tls_security_level = may
smtpd_tls_chain_files = $tls/key.pem, $tls/cert.pem
smtpd_tls_protocols = >=TLSv1.2
smtpd_tls_loglevel = 1
smtp_tls_security_level = $outgoing_tls
smtp_tls_protocols = >=TLSv1.2
smtp_tls_CAfile = /etc/ssl/certs/ca-certificates.crt
smtp_tls_loglevel = 1
smtp_tls_session_cache_database = lmdb:\$data_directory/smtp_scache
smtpd_tls_session_cache_database = lmdb:\$data_directory/smtpd_scache
default_database_type = lmdb

# The mailer refuses a message it has stored before by this id, so ids must not repeat.
enable_long_queue_ids = yes
maximal_queue_lifetime = 5d
bounce_queue_lifetime = 1d
# Failures go back to the signed bounce address; never copy third parties or local users.
notify_classes =
CONF

if [ -n "${RELAYHOST:-}" ]; then
  umask 077
  echo "$RELAYHOST ${RELAYHOST_USER:-}:$(cat /run/secrets/relayhost_password)" >/etc/postfix/sasl_passwd
  umask 022
  postmap lmdb:/etc/postfix/sasl_passwd
  cat >>/etc/postfix/main.cf <<CONF
relayhost = $RELAYHOST
smtp_sasl_auth_enable = yes
smtp_sasl_password_maps = lmdb:/etc/postfix/sasl_passwd
smtp_sasl_security_options = noanonymous
smtp_sasl_mechanism_filter = plain, login
CONF
fi

# The queue lives in a volume; set its owners again in case a new image has other user ids.
postfix set-permissions >/dev/null 2>&1 || true
postfix check

# Take over renewed certificates without a restart.
(
  while sleep 300; do
    if [ -s /certs/fullchain.pem ] && ! cmp -s /certs/fullchain.pem "$tls/cert.pem"; then
      install_cert && postfix reload
    fi
  done
) &
exec postfix start-fg
