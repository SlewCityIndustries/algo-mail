#!/usr/bin/env bash
# Copyright (c) 2026 SlewCityIndustries
# Licensed under the MIT License. See LICENSE file in the project root.
#
# Installs or updates AlgoMail on a server with Docker. Asks for your domain on the first run. Safe to run again.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SECRETS="$ROOT/secrets"
ENV_FILE="$ROOT/.env"
ASSUME_YES=0
declare -A GIVEN=()

say()  { printf '\n\033[1;34m==>\033[0m %s\n' "$*"; }
ok()   { printf '  \033[32mok\033[0m    %s\n' "$*"; }
bad()  { printf '  \033[31mfix\033[0m   %s\n' "$*"; PROBLEMS=$((PROBLEMS + 1)); }
die()  { printf 'Error: %s\n' "$*" >&2; exit 1; }
PROBLEMS=0

usage() {
  cat <<'USAGE'
Usage: sudo ./install.sh [command] [options]

  install                Set up (asks for your domain the first time), or apply changes and update. The default.
  configure              Answer the setup questions again, then install.
  create-admin <name> [--forward you@elsewhere.com]
                         Create the administrator <name>@your-domain and print a link to set the password.
  dns                    Print the DNS records to create.
  check                  Test DNS, certificates, web, mail ports and the way out to other mail servers.
  certs                  Ask Let's Encrypt now for certificates still missing (after fixing DNS). Bundled proxy only.
  status                 Show the containers.
  logs [service]         Follow the logs: api, mailer, postfix, dovecot, roundcube, web, proxy, certbot, db or certsync.

Options for install and configure, to answer the questions ahead of time (for scripts):
  --domain example.com     Domain of the email addresses.
  --name "My Mail"         Name of the service, shown to users. Default: AlgoMail
  --web-host NAME          Portal host name. Default: mail.<domain>
  --webmail-host NAME      Webmail host name. Default: webmail.<domain>
  --mx-host NAME           Mail server host name. Default: mx.<domain>
  --email you@example.com  Contact address for Let's Encrypt.
  --own-proxy              Do not start the bundled nginx proxy and certbot; you run your own reverse proxy.
  --yes                    Take the defaults for every question that was not answered by an option.
USAGE
}

compose() { docker compose --project-directory "$ROOT" "$@"; }
# Reads one value from .env without running it as a script.
setting() { [[ -f "$ENV_FILE" ]] && sed -n "s/^$1=//p" "$ENV_FILE" | tail -1 | sed -E 's/^"(.*)"$/\1/' || true; }
# Writes one value into .env, replacing the line that has it or adding one.
set_setting() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp)"
  if grep -q "^$key=" "$ENV_FILE"; then
    awk -v k="$key" -v v="$value" 'BEGIN { FS = OFS = "=" } $1 == k && !done { print k "=" v; done = 1; next } { print }' "$ENV_FILE" >"$tmp"
  else
    cat "$ENV_FILE" >"$tmp"; printf '%s=%s\n' "$key" "$value" >>"$tmp"
  fi
  cat "$tmp" >"$ENV_FILE"; rm -f "$tmp"
}

HOST_RE='^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$'
EMAIL_RE='^[^@[:space:]]+@([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$'

# ask <variable> <question> <default> <pattern> <explanation of the pattern>
ask() {
  local var="$1" question="$2" default="$3" pattern="$4" rule="$5" answer
  if [[ -n "${GIVEN[$var]:-}" ]]; then answer="${GIVEN[$var]}"
  elif (( ASSUME_YES )) || [[ ! -r /dev/tty ]]; then answer="$default"
  else
    while :; do
      read -r -p "  $question${default:+ [$default]}: " answer </dev/tty || die "No answer."
      answer="${answer:-$default}"
      [[ "$answer" =~ $pattern ]] && break
      printf '    %s\n' "$rule"
    done
  fi
  [[ "$answer" =~ $pattern ]] || die "$question: \"$answer\" is not valid. $rule"
  printf -v "$var" '%s' "$answer"
}

# Installs from before the nginx proxy used Caddy: switch them over. certbot gets new certificates by itself.
migrate_settings() {
  [[ -f "$ENV_FILE" ]] || return 0
  local profiles; profiles="$(setting COMPOSE_PROFILES)"
  if [[ ",$profiles," == *,caddy,* ]]; then
    profiles=",$profiles,"; profiles="${profiles//,caddy,/,proxy,}"; profiles="${profiles#,}"; profiles="${profiles%,}"
    set_setting COMPOSE_PROFILES "$profiles"
    ok "The bundled proxy is now nginx with certbot instead of Caddy (COMPOSE_PROFILES=$profiles)"
  fi
  if [[ "$(setting CERT_SOURCE)" == ./data/caddy && -z "$(setting CERT_FILE)" ]]; then
    set_setting CERT_SOURCE ./data/letsencrypt
  fi
}

configure() {
  [[ -f "$ENV_FILE" ]] || install -m 0600 "$ROOT/.env.example" "$ENV_FILE"
  local current domain
  say "Setting up your mail service (Enter keeps the value in brackets)"
  current="$(setting MAIL_DOMAIN)"; [[ "$current" != example.com ]] || current=""
  ask MAIL_DOMAIN "Domain of the email addresses (anyone@...)" "$current" "$HOST_RE" "A domain name in lowercase, such as example.com."
  domain="$MAIL_DOMAIN"
  # Host names that still point at another domain (an earlier answer, or the example) start again from the new one.
  pick() { local v; v="$(setting "$1")"; [[ -n "$v" && "$v" == *".$domain" ]] && printf '%s' "$v" || printf '%s.%s' "$2" "$domain"; }
  current="$(setting SITE_NAME)"
  ask SITE_NAME "Name of the service, shown to your users" "${current:-AlgoMail}" '^[^#"$\\`]{1,40}$' 'Up to 40 characters, without # " $ \ or `.'
  ask WEB_HOST "Host name of the web portal" "$(pick WEB_HOST mail)" "$HOST_RE" "A host name in lowercase."
  ask WEBMAIL_HOST "Host name of the webmail" "$(pick WEBMAIL_HOST webmail)" "$HOST_RE" "A host name in lowercase."
  ask MX_HOST "Host name of the mail server (MX)" "$(pick MX_HOST mx)" "$HOST_RE" "A host name in lowercase."
  [[ "$WEB_HOST" != "$WEBMAIL_HOST" && "$WEB_HOST" != "$MX_HOST" && "$WEBMAIL_HOST" != "$MX_HOST" ]] || die "The three host names must differ."

  local profiles; profiles="$(setting COMPOSE_PROFILES)"
  [[ -z "${GIVEN[OWN_PROXY]:-}" ]] || profiles=""
  if [[ -z "${GIVEN[OWN_PROXY]:-}" && -z "${GIVEN[MAIL_DOMAIN]:-}" ]] && (( ! ASSUME_YES )) && [[ -r /dev/tty ]]; then
    local yn; ask yn "Start the bundled nginx reverse proxy on ports 80 and 443, with Let's Encrypt certificates? (no: you run your own)" \
      "$([[ "$profiles" == *proxy* ]] && echo yes || echo no)" '^(yes|no|y|n)$' "Answer yes or no."
    [[ "$yn" == y* ]] && profiles=proxy || profiles=""
  fi
  set_setting COMPOSE_PROFILES "$profiles"
  if [[ "$profiles" == *proxy* ]]; then
    current="$(setting ACME_EMAIL)"
    ask ACME_EMAIL "Your email address, for Let's Encrypt (not at $domain)" "$current" "$EMAIL_RE" "An email address."
    set_setting ACME_EMAIL "$ACME_EMAIL"
    [[ -n "$(setting CERT_FILE)" ]] || set_setting CERT_SOURCE ./data/letsencrypt
  else
    cat <<TEXT

    Your own reverse proxy must forward https://$WEB_HOST to 127.0.0.1:$(setting LOCAL_HTTP_PORT) and
    https://$WEBMAIL_HOST to 127.0.0.1:$(setting LOCAL_WEBMAIL_PORT). proxy/nginx-example.conf shows how.
    Postfix and Dovecot need a certificate for $MX_HOST: set CERT_SOURCE, CERT_FILE and KEY_FILE in .env.
TEXT
  fi
  local key; for key in MAIL_DOMAIN SITE_NAME WEB_HOST WEBMAIL_HOST MX_HOST; do set_setting "$key" "${!key}"; done
  ok "Saved in $ENV_FILE"
}

load_settings() {
  [[ -f "$ENV_FILE" ]] || die "There is no .env yet. Run: sudo $ROOT/install.sh"
  DOMAIN="$(setting MAIL_DOMAIN)"; WEB_HOST="$(setting WEB_HOST)"; MX_HOST="$(setting MX_HOST)"; WEBMAIL_HOST="$(setting WEBMAIL_HOST)"
  SELECTOR="$(setting DKIM_SELECTOR)"; LOCAL_PORT="$(setting LOCAL_HTTP_PORT)"; LOCAL_WEBMAIL_PORT="$(setting LOCAL_WEBMAIL_PORT)"
  RELAYHOST="$(setting RELAYHOST)"; SITE_NAME="$(setting SITE_NAME)"; SITE_NAME="${SITE_NAME:-AlgoMail}"
  USE_PROXY=0; [[ "$(setting COMPOSE_PROFILES)" != *proxy* ]] || USE_PROXY=1
  local name
  for name in DOMAIN WEB_HOST WEBMAIL_HOST MX_HOST; do
    [[ "${!name}" =~ $HOST_RE ]] || die "$name in .env must be a plain lowercase name, not \"${!name}\". Run: sudo ./install.sh configure"
  done
  [[ "$DOMAIN" != example.com ]] || die "MAIL_DOMAIN is still example.com. Run: sudo ./install.sh configure"
  [[ "$SELECTOR" =~ ^[a-z0-9-]+$ ]] || die "DKIM_SELECTOR in .env may use a-z, 0-9 and dashes."
  if (( USE_PROXY )); then
    [[ "$(setting ACME_EMAIL)" =~ $EMAIL_RE ]] || die "ACME_EMAIL in .env must be your email address. Run: sudo ./install.sh configure"
  elif [[ -z "$(setting CERT_FILE)" ]]; then
    printf '\033[33mNote:\033[0m without the bundled proxy, set CERT_SOURCE, CERT_FILE and KEY_FILE in .env, or the mail ports keep a self-signed certificate.\n'
  fi
}

check_server() {
  command -v docker >/dev/null && docker compose version >/dev/null 2>&1 || die "Docker with the Compose plugin is missing. See https://docs.docker.com/engine/install/"
  command -v openssl >/dev/null && command -v curl >/dev/null || die "This needs openssl and curl, for example: apt-get install openssl curl"
}

check_ports() {
  local port
  # On a later run our own containers hold the ports.
  if [[ -z "$(compose ps -q postfix 2>/dev/null)" ]]; then
    for port in 25 465 587 993; do
      [[ -z "$(ss -ltnH "sport = :$port")" ]] || die "Port $port is in use by another mail server. Debian often runs exim4 or postfix: sudo systemctl disable --now exim4 postfix"
    done
  fi
  if (( USE_PROXY )) && [[ -z "$(compose ps -q proxy 2>/dev/null)" ]]; then
    for port in 80 443; do
      [[ -z "$(ss -ltnH "sport = :$port")" ]] || die "Port $port is in use, probably by another web server. Stop it, or run \"sudo ./install.sh configure\" and answer no to the bundled proxy."
    done
  fi
  [[ "$LOCAL_PORT" =~ ^[0-9]+$ && "$LOCAL_WEBMAIL_PORT" =~ ^[0-9]+$ ]] || die "LOCAL_HTTP_PORT and LOCAL_WEBMAIL_PORT in .env must be port numbers."
  [[ -n "$(compose ps -q --status running web 2>/dev/null)" ]] || [[ -z "$(ss -ltnH "sport = :$LOCAL_PORT")" ]] ||
    die "Port $LOCAL_PORT is in use by another program. Set LOCAL_HTTP_PORT in .env to a free port."
  [[ -n "$(compose ps -q --status running roundcube 2>/dev/null)" ]] || [[ -z "$(ss -ltnH "sport = :$LOCAL_WEBMAIL_PORT")" ]] ||
    die "Port $LOCAL_WEBMAIL_PORT is in use by another program. Set LOCAL_WEBMAIL_PORT in .env to a free port."
}

prepare_secrets() {
  # Only root can enter the folder. The files themselves are readable, because the containers run as other users.
  install -d -m 0700 "$SECRETS"
  local name
  for name in db_admin_password db_password db_dovecot_password roundcube_db_password roundcube_des_key app_secret; do
    [[ -s "$SECRETS/$name" ]] || openssl rand -hex 32 >"$SECRETS/$name"
  done
  [[ -s "$SECRETS/dkim.pem" ]] || { say "Creating the DKIM key"; openssl genrsa -out "$SECRETS/dkim.pem" 2048 2>/dev/null; }
  [[ -e "$SECRETS/relayhost_password" ]] || : >"$SECRETS/relayhost_password"
  # Keys for push notifications to the mobile app (docs/MOBILE.md). Empty: no notifications.
  local f
  for f in push_fcm.json push_apns.p8; do [[ -e "$SECRETS/$f" ]] || : >"$SECRETS/$f"; done
  chmod 0644 "$SECRETS"/*
  # certbot's certificates and keys, read by the proxy and certsync.
  install -d -m 0700 "$ROOT/data" "$ROOT/data/letsencrypt"
}

# Fingerprint of the files that containers read directly. A running container keeps seeing the old version of a
# replaced file, and Compose does not notice such a change.
mounted_files() { find "$ROOT/roundcube" -type f -print0 | sort -z | xargs -0 cat - "$SECRETS"/* "$ROOT/certsync/certsync.sh" "$ROOT/postgres/roles.sh" "$ROOT/proxy/certbot.sh" | sha256sum; }

start_stack() {
  local -a recreate=()
  [[ "$(cat "$SECRETS/.applied" 2>/dev/null)" == "$(mounted_files)" ]] || recreate=(--force-recreate)
  say "Building and starting the containers (the first build takes a few minutes)"
  compose build --pull
  compose pull -q roundcube certsync
  (( ! USE_PROXY )) || compose pull -q certbot
  compose up -d "${recreate[@]}" --wait db && compose exec -T db sh /docker-entrypoint-initdb.d/10-roles.sh </dev/null || die "The database does not start: sudo ./install.sh logs db"
  compose up -d "${recreate[@]}" --remove-orphans --wait --wait-timeout 300 || { compose ps -a; compose logs --tail 30 >&2; die "Not every container became healthy; see above."; }
  mounted_files >"$SECRETS/.applied"
  if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then
    local port ports=(25 465 587 993); (( ! USE_PROXY )) || ports+=(80 443)
    for port in "${ports[@]}"; do ufw allow "$port/tcp" >/dev/null; done
    ok "Opened ports ${ports[*]} in ufw"
  fi
}

public_ip() {
  local ip; ip="$(setting PUBLIC_IP)"
  [[ -n "$ip" ]] || ip="$(curl -4fsS --max-time 8 https://1.1.1.1/cdn-cgi/trace 2>/dev/null | sed -n 's/^ip=//p' || true)"
  [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || ip=YOUR.SERVER.IP
  printf '%s' "$ip"
}
dkim_public() { openssl rsa -in "$SECRETS/dkim.pem" -pubout -outform DER 2>/dev/null | base64 -w0; }
# The name to enter at a DNS provider: relative to the domain, or "@" for the domain itself.
rel() { [[ "$1" == "$DOMAIN" ]] && printf '@' || printf '%s' "${1%."$DOMAIN"}"; }

print_dns() {
  local ip row='  %-5s %-22s %-44s %s\n'; ip="$(public_ip)"
  printf '\nDNS records for %s (create them at your DNS provider)\n\n' "$DOMAIN"
  # shellcheck disable=SC2059
  {
    printf "$row" Type Name Content Note
    printf "$row" A "$(rel "$WEB_HOST")" "$ip" ""
    printf "$row" A "$(rel "$WEBMAIL_HOST")" "$ip" ""
    printf "$row" A "$(rel "$MX_HOST")" "$ip" "never through a web proxy (Cloudflare: DNS only)"
    printf "$row" MX @ "$MX_HOST" "priority 10, create this one last"
    printf "$row" TXT @ "v=spf1 mx ~all" "see the note on SPF below"
    printf "$row" TXT "$(rel "$MX_HOST")" "v=spf1 a -all" ""
    printf "$row" TXT _dmarc "v=DMARC1; p=none; rua=mailto:dmarc@$DOMAIN" ""
    printf "$row" TXT "$SELECTOR._domainkey" "(the next line, all of it)" ""
  }
  printf '\nv=DKIM1; k=rsa; p=%s\n' "$(dkim_public)"
  cat <<TEXT

  Reverse DNS (set by the server's provider, not at your DNS provider):  $ip  ->  $MX_HOST

Before you change MX: today's MX records decide where $DOMAIN mail goes now. Once they are replaced,
mailboxes at the old provider get no new mail. Create their users here first.
Keep only one SPF record: merge "mx" into the existing one if other services send mail for $DOMAIN.
TEXT
}

# Asks a public resolver, so that local caches and hosts files do not hide a mistake.
lookup() {
  curl -fsS --max-time 8 -H 'accept: application/dns-json' "https://cloudflare-dns.com/dns-query?name=$1&type=$2" 2>/dev/null |
    sed -n 's/.*"Answer":\[\([^]]*\)\].*/\1/p' | grep -o '"data":"\([^"\\]\|\\.\)*"' | sed -E 's/^"data":"(.*)"$/\1/; s/\\"( \\")?//g; s/\.$//' || true
}

check_all() {
  local ip out; ip="$(public_ip)"
  say "Containers"
  local service state services=(db api mailer dovecot postfix roundcube web certsync)
  (( ! USE_PROXY )) || services+=(proxy certbot)
  for service in "${services[@]}"; do
    state="$(compose ps --format '{{.State}} {{.Health}}' "$service" 2>/dev/null)"
    case "$state" in "running healthy"|"running ") ok "$service" ;; *) bad "$service is ${state:-not running}: sudo ./install.sh logs $service" ;; esac
  done
  say "On this server"
  curl -fsS --max-time 10 -o /dev/null "http://127.0.0.1:$LOCAL_PORT/api/health" && ok "The web app and API answer" || bad "The web app does not answer on port $LOCAL_PORT"
  # Through the bundled proxy on this server, or through your own proxy by its public address.
  local -a via=(); (( ! USE_PROXY )) || via=(--resolve "$WEB_HOST:443:127.0.0.1" --resolve "$WEBMAIL_HOST:443:127.0.0.1")
  curl -fsS --max-time 10 -o /dev/null "${via[@]}" "https://$WEB_HOST/api/health" 2>/dev/null &&
    ok "https://$WEB_HOST works with a trusted certificate" || bad "https://$WEB_HOST does not work yet (DNS, or the certificate: sudo ./install.sh logs certbot; after fixing DNS: sudo ./install.sh certs)"
  out="$(curl -fsS --max-time 10 "${via[@]}" "https://$WEBMAIL_HOST/" 2>/dev/null || true)"
  grep -q 'id="rcmloginuser"' <<<"$out" && ok "https://$WEBMAIL_HOST shows the webmail sign-in" || bad "https://$WEBMAIL_HOST does not show the webmail"
  out="$(echo QUIT | timeout 15 openssl s_client -connect 127.0.0.1:25 -starttls smtp -servername "$MX_HOST" -verify_hostname "$MX_HOST" 2>/dev/null || true)"
  grep -q 'Verify return code: 0' <<<"$out" && ok "SMTP offers TLS with a trusted certificate for $MX_HOST" || bad "SMTP has no trusted certificate for $MX_HOST yet: sudo ./install.sh logs certsync"
  local port
  for port in 465 993; do
    out="$(echo QUIT | timeout 15 openssl s_client -connect "127.0.0.1:$port" -servername "$MX_HOST" -verify_hostname "$MX_HOST" 2>/dev/null || true)"
    grep -q 'Verify return code: 0' <<<"$out" && ok "Port $port for mail programs answers with a trusted certificate" || bad "Port $port for mail programs has no trusted certificate for $MX_HOST yet"
  done
  if [[ -n "$RELAYHOST" ]]; then ok "Outgoing mail goes through $RELAYHOST"
  elif timeout 10 bash -c 'exec 3<>/dev/tcp/gmail-smtp-in.l.google.com/25 && head -1 <&3' 2>/dev/null | grep -q '^220'; then ok "Outgoing port 25 is open"
  else bad "Outgoing port 25 is blocked. Ask the provider to open it, or set RELAYHOST in .env"; fi
  say "DNS, as seen from outside"
  [[ "$ip" != YOUR.SERVER.IP ]] || bad "Could not detect this server's public address. Set PUBLIC_IP in .env"
  [[ "$(lookup "$MX_HOST" A)" == "$ip" ]] && ok "$MX_HOST points to $ip" || bad "$MX_HOST must have the A record $ip, not through a web proxy. It has: $(lookup "$MX_HOST" A | xargs)"
  [[ -n "$(lookup "$WEB_HOST" A)" ]] && ok "$WEB_HOST has an address" || bad "$WEB_HOST has no A record"
  [[ -n "$(lookup "$WEBMAIL_HOST" A)" ]] && ok "$WEBMAIL_HOST has an address" || bad "$WEBMAIL_HOST has no A record"
  [[ "$(lookup "$DOMAIN" MX | awk '{print $2}' | sed 's/\.$//')" == "$MX_HOST" ]] && ok "MX of $DOMAIN is $MX_HOST" || bad "MX of $DOMAIN must be only $MX_HOST. It is: $(lookup "$DOMAIN" MX | xargs)"
  out="$(lookup "$DOMAIN" TXT | grep '^v=spf1' || true)"
  [[ "$(grep -c . <<<"$out")" == 1 ]] && grep -Eq '(^| )\+?mx( |$)|'"${ip//./\\.}" <<<"$out" && ok "SPF: $out" || bad "SPF must be one TXT record that contains \"mx\". It is: ${out:-missing}"
  [[ "$(lookup "$SELECTOR._domainkey.$DOMAIN" TXT | tr -d ' ')" == *"p=$(dkim_public)"* ]] && ok "DKIM key matches" || bad "The TXT record $SELECTOR._domainkey.$DOMAIN is missing or has another key"
  [[ "$(lookup "_dmarc.$DOMAIN" TXT)" == v=DMARC1* ]] && ok "DMARC record exists" || bad "The TXT record _dmarc.$DOMAIN is missing"
  out="$(lookup "$(awk -F. '{print $4"."$3"."$2"."$1}' <<<"$ip").in-addr.arpa" PTR)"
  [[ "$out" == "$MX_HOST" ]] && ok "Reverse DNS of $ip is $MX_HOST" || bad "Reverse DNS of $ip should be $MX_HOST. It is: ${out:-missing}. Many servers refuse your mail without it"
  echo
  if (( PROBLEMS )); then echo "$PROBLEMS to fix. \"sudo ./install.sh dns\" prints the records."; return 1; fi
  echo "Everything is in order."
}

finish() {
  say "$SITE_NAME is running"
  print_dns
  cat <<TEXT

Next:
  1. sudo ./install.sh create-admin yourname
  2. Create the DNS records above, the MX record last.$( (( USE_PROXY )) && printf '\n     The certificates arrive by themselves a few minutes after the A records exist,\n     or at once after \"sudo ./install.sh certs\".')
  3. sudo ./install.sh check
  4. Sign in at https://$WEB_HOST/login and set your Algorand address under Pricing.
  5. Read and write mail at https://$WEBMAIL_HOST
TEXT
}

parse_install_options() {
  while (($#)); do case "$1" in
    --domain|--name|--web-host|--webmail-host|--mx-host|--email)
      (($# >= 2)) || { usage >&2; exit 2; }
      case "$1" in
        --domain) GIVEN[MAIL_DOMAIN]="$2" ;; --name) GIVEN[SITE_NAME]="$2" ;; --web-host) GIVEN[WEB_HOST]="$2" ;;
        --webmail-host) GIVEN[WEBMAIL_HOST]="$2" ;; --mx-host) GIVEN[MX_HOST]="$2" ;; --email) GIVEN[ACME_EMAIL]="$2" ;;
      esac; shift 2 ;;
    --own-proxy) GIVEN[OWN_PROXY]=1; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    *) usage >&2; exit 2 ;;
  esac; done
}

main() {
  local command=install
  case "${1:-}" in
    install|configure|dns|check|certs|status|logs|create-admin) command="$1"; shift ;;
    -h|--help|help) usage; return ;;
  esac
  [[ $EUID -eq 0 ]] || die "Run this with sudo: sudo $ROOT/install.sh $command"
  case "$command" in
    install|configure)
      parse_install_options "$@"
      check_server
      migrate_settings
      # Ask on the first run, on "configure", or when options were given.
      if [[ "$command" == configure || ! -f "$ENV_FILE" || ${#GIVEN[@]} -gt 0 ]] || [[ "$(setting MAIL_DOMAIN)" == example.com ]]; then configure; fi
      load_settings; prepare_secrets; check_ports; start_stack; finish ;;
    dns) load_settings; print_dns ;;
    check) load_settings; check_all ;;
    certs) load_settings; (( USE_PROXY )) || die "The bundled proxy is off; your own tool gets the certificates."
      compose restart certbot
      # certbot's answers for the three names, for up to two minutes.
      timeout 120 docker compose --project-directory "$ROOT" logs -f --since 5s certbot || true ;;
    status) compose ps -a ;;
    logs) compose logs -f --tail 100 "$@" ;;
    create-admin) load_settings; compose exec -T api node dist/cli.js create-admin "$@" ;;
  esac
}
main "$@"
