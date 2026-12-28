#!/bin/sh
set -eu

owner_password=${POSTGRES_PASSWORD:-}
application_password=${AETHERPAY_DB_PASSWORD:-}
if [ "${#owner_password}" -lt 20 ] || [ "${#application_password}" -lt 20 ] || [ "$owner_password" = "$application_password" ]; then
  printf '%s\n' 'Use distinct PostgreSQL owner and application passwords of at least 20 characters.' >&2
  exit 1
fi

psql --no-psqlrc --set=ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\getenv app_password AETHERPAY_DB_PASSWORD
CREATE ROLE aether_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'app_password';
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO aether_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aether_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO aether_app;
SQL
