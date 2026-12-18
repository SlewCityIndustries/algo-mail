#!/usr/bin/env bash
# Copyright (c) 2026 SlewCityIndustries
# Licensed under the MIT License. See LICENSE file in the project root.
# Restores an archive made by backup.sh. Usage: sudo scripts/restore.sh <archive> [--yes]
# Replaces the databases, all mailboxes, .env and secrets/ of this installation. On a new server, run install.sh afterwards.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
FILE="${1:-}"
[[ $EUID -eq 0 ]] || { echo "Run this with sudo." >&2; exit 1; }
[[ -f "$FILE" ]] || { echo "Usage: sudo scripts/restore.sh <archive> [--yes]" >&2; exit 2; }
if [[ "${2:-}" != --yes ]]; then
  read -rp "This replaces all current mail, users and settings with $(basename "$FILE"). Type RESTORE to go on: " answer
  [[ "$answer" == RESTORE ]] || { echo "Nothing was changed."; exit 1; }
fi
compose() { docker compose --project-directory "$ROOT" "$@"; }

umask 077
work="$(mktemp -d -p "$(dirname "$FILE")")"
trap 'rm -rf "$work"' EXIT
tar -C "$work" -xf "$FILE" algomail.dump roundcube.dump mailboxes.tar.gz .env secrets
[[ -s "$work/algomail.dump" && -s "$work/mailboxes.tar.gz" && -s "$work/secrets/app_secret" ]] || { echo "This archive is not complete." >&2; exit 1; }

running=0
if [[ -n "$(compose ps -q api 2>/dev/null)" ]]; then running=1; compose stop roundcube postfix dovecot mailer api; fi
stamp="$(date +%Y-%m-%d-%H%M%S)"
[[ ! -f "$ROOT/.env" ]] || cp -a "$ROOT/.env" "$ROOT/.env.before-$stamp"
[[ ! -d "$ROOT/secrets" ]] || mv "$ROOT/secrets" "$ROOT/secrets.before-$stamp"
cp -a "$work/.env" "$work/secrets" "$ROOT/"

compose up -d --force-recreate --wait db
compose exec -T db psql -v ON_ERROR_STOP=1 -q -U postgres -c 'DROP DATABASE IF EXISTS algomail WITH (FORCE)' -c 'DROP DATABASE IF EXISTS roundcube WITH (FORCE)'
# Creates both databases again, and gives the roles the restored passwords.
compose exec -T db sh /docker-entrypoint-initdb.d/10-roles.sh
for db in algomail roundcube; do compose exec -T db pg_restore -U postgres --exit-on-error -d "$db" <"$work/$db.dump"; done
compose run --rm -T --no-deps --entrypoint sh dovecot -c 'find /srv/mail -mindepth 1 -delete && tar -C /srv/mail -xzf -' <"$work/mailboxes.tar.gz"
if (( running )); then compose up -d --force-recreate --wait; echo "Restored and running.";
else echo "Restored. Now run: sudo $ROOT/install.sh"; fi
[[ ! -d "$ROOT/secrets.before-$stamp" ]] || echo "The previous settings are in .env.before-$stamp and secrets.before-$stamp. Delete them when all is well."
