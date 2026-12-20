#!/usr/bin/env bash
# Copyright (c) 2026 SlewCityIndustries
# Licensed under the MIT License. See LICENSE file in the project root.
# Writes one archive with the databases, all mailboxes, .env and secrets/. Usage: sudo scripts/backup.sh [folder] [days to keep]
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
DEST="${1:-$ROOT/backups}"
KEEP_DAYS="${2:-7}"
[[ $EUID -eq 0 ]] || { echo "Run this with sudo." >&2; exit 1; }
[[ "$KEEP_DAYS" =~ ^[0-9]+$ ]] || { echo "Days to keep must be a number." >&2; exit 2; }

umask 077
install -d -m 0700 "$DEST"
# On the same disk as the result: mailboxes can be larger than /tmp.
work="$(mktemp -d -p "$DEST")"
compose() { docker compose --project-directory "$ROOT" "$@"; }
trap 'rm -rf "$work"; [[ -z "${paused:-}" ]] || compose unpause dovecot >/dev/null 2>&1' EXIT
for db in algomail roundcube; do
  compose exec -T db pg_dump -U postgres -Fc "$db" >"$work/$db.dump"
  # An unreadable dump must not count as a backup.
  compose exec -T db pg_restore --list <"$work/$db.dump" >/dev/null
done
# Nobody may move files while they are copied. Mail that arrives meanwhile waits in the mailer.
compose pause dovecot >/dev/null 2>&1; paused=1
# A separate container without network: "compose run dovecot" would ask for Dovecot's fixed address, which the
# paused container still holds.
volume="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/srv/mail"}}{{.Name}}{{end}}{{end}}' "$(compose ps -q dovecot)")"
[[ -n "$volume" ]] || { echo "Dovecot is not running, so its mailboxes cannot be found." >&2; exit 1; }
docker run --rm --network none -v "$volume:/srv/mail:ro" --entrypoint tar algomail-dovecot -C /srv/mail -czf - . >"$work/mailboxes.tar.gz" 2>"$work/log" || { cat "$work/log" >&2; exit 1; }
compose unpause dovecot >/dev/null 2>&1; paused=
gzip -t "$work/mailboxes.tar.gz"
cp -a "$ROOT/.env" "$ROOT/secrets" "$work/"
file="$DEST/algomail-$(date +%Y-%m-%d-%H%M%S).tar"
tar -C "$work" -cf "$file.part" algomail.dump roundcube.dump mailboxes.tar.gz .env secrets
mv "$file.part" "$file"
find "$DEST" -maxdepth 1 -name 'algomail-*.tar' -mtime "+$KEEP_DAYS" -delete
echo "$file ($(du -h "$file" | cut -f1)). It contains keys and private mail: store copies encrypted."
