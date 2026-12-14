#!/bin/sh
set -eu
: "${INDEXER_PASSWORD:?Set INDEXER_PASSWORD}"
: "${QUERY_PASSWORD:?Set QUERY_PASSWORD}"
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  --set=indexer_password="$INDEXER_PASSWORD" --set=query_password="$QUERY_PASSWORD" <<'SQL'
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE ROLE lucent_indexer LOGIN PASSWORD :'indexer_password' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE ROLE lucent_query LOGIN PASSWORD :'query_password' NOSUPERUSER NOCREATEDB NOCREATEROLE;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA lucent AUTHORIZATION lucent_indexer;
GRANT USAGE ON SCHEMA lucent TO lucent_query;
ALTER DEFAULT PRIVILEGES FOR ROLE lucent_indexer IN SCHEMA lucent GRANT SELECT ON TABLES TO lucent_query;
ALTER ROLE lucent_query SET default_transaction_read_only = on;
ALTER ROLE lucent_query SET statement_timeout = '10s';
SQL
