#!/bin/sh
set -eu
export PGPASSWORD="$(cat /run/secrets/bootstrap-password)"
export LOCAL_OWNER_PASS="$(cat /run/secrets/owner-password)"
export LOCAL_RUNTIME_PASS="$(cat /run/secrets/runtime-password)"
psql --no-psqlrc --set ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -f /opt/profitguard/bootstrap.sql
psql --no-psqlrc --set ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\getenv owner_pass LOCAL_OWNER_PASS
\getenv app_pass LOCAL_RUNTIME_PASS
ALTER ROLE profitguard_owner PASSWORD :'owner_pass';
ALTER ROLE profitguard_app PASSWORD :'app_pass';
SQL
