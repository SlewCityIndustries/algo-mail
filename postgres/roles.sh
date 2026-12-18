#!/bin/sh
# Copyright (c) 2026 SlewCityIndustries
# Licensed under the MIT License. See LICENSE file in the project root.
# Creates the databases and their roles, none of them a superuser. Runs when the database volume is new, and again
# from install.sh and restore.sh: existing roles only get the passwords in secrets/.
set -eu
psql -v ON_ERROR_STOP=1 -q -U postgres \
  -v app="$(cat /run/secrets/db_password)" -v dovecot="$(cat /run/secrets/db_dovecot_password)" -v roundcube="$(cat /run/secrets/roundcube_db_password)" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN', r) FROM unnest(ARRAY['algomail','algomail_dovecot','roundcube']) r
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) \gexec
ALTER ROLE algomail PASSWORD :'app';
ALTER ROLE algomail_dovecot PASSWORD :'dovecot';
ALTER ROLE roundcube PASSWORD :'roundcube';
SELECT format('CREATE DATABASE %I OWNER %I', d, d) FROM unnest(ARRAY['algomail','roundcube']) d
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = d) \gexec
REVOKE CONNECT ON DATABASE algomail, roundcube FROM PUBLIC;
GRANT CONNECT ON DATABASE algomail TO algomail_dovecot;
SQL
