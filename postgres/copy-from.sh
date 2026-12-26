#!/bin/bash
# Copies another Postgres database of the same major version into this one. Runs inside the database server.
#
#   copy-from.sh <file with the source connection string>
#
# The source is only read: pg_dump works from one snapshot and takes no locks that stop the applications. The
# connection file is deleted as soon as it has been read. Progress goes to $COPY_LOG; the last line is
# "COPY DONE" or "COPY FAILED". An existing copy is replaced only with COPY_REPLACE=1.
set -uo pipefail
LOG=${COPY_LOG:-/data/copy.log}
OUT=/data/dump
JOBS=${COPY_JOBS:-4}
DB=${COPY_DB:-postgres}
ROLE=${COPY_ROLE:-supabase_read_only_user}
exec >"$LOG" 2>&1
say() { echo "$(date -u +%H:%M:%S) $*"; }
stop() { say "$*"; rm -rf "$OUT"; echo "COPY FAILED"; exit 1; }
trap 'rm -f "$1"' EXIT
SRC=$(cat "$1") || stop "no source given"
rm -f "$1"
export PGPASSWORD=${POSTGRES_PASSWORD:-}
to() { psql -X -q -v ON_ERROR_STOP=1 -h /var/run/postgresql -U supabase_admin -d "$DB" "$@"; }

# Everything except what the server and its extensions own themselves.
SKIP="'information_schema','cron','extensions','graphql','graphql_public','net','pgbouncer','realtime','vault','pgsodium','pgsodium_masks','supabase_functions','_realtime','_analytics'"
SCHEMAS=$(psql -X -At "$SRC" -c "select nspname from pg_namespace where nspname !~ '^pg_' and nspname not in ($SKIP) order by 1") || stop "cannot read the source"
say "schemas: $(echo $SCHEMAS)"
if [ "$(to -At -c "select count(*) from pg_tables where schemaname='public'")" != 0 ] && [ "${COPY_REPLACE:-}" != 1 ]; then stop "this database already has tables (set COPY_REPLACE=1 to replace them)"; fi

ARGS=()
for s in $SCHEMAS; do ARGS+=(-n "\"$s\""); done
rm -rf "$OUT"
say "reading the source with $JOBS connections"
pg_dump "$SRC" --role="$ROLE" -Fd -j "$JOBS" -Z "${COPY_ZIP:-lz4:1}" --no-publications --no-subscriptions "${ARGS[@]}" -f "$OUT" || stop "reading failed"
say "read $(du -sh "$OUT" | cut -f1)"

say "preparing"
for s in $SCHEMAS; do [ "$s" = public ] || to -c "drop schema if exists \"$s\" cascade" || stop "could not clear $s"; done
to <<'SQL' || stop "preparing failed"
drop schema public cascade;
create schema public authorization postgres;
grant usage on schema public to anon, authenticated, service_role;
grant all on schema public to postgres, service_role;
create extension if not exists vector with schema public;
create extension if not exists pg_trgm with schema public;
create extension if not exists pgcrypto with schema extensions;
create extension if not exists "uuid-ossp" with schema extensions;
create extension if not exists pg_net;
create extension if not exists pg_cron;
SQL
pg_restore -l "$OUT" | grep -v ' SCHEMA - public ' > "$OUT.list"

# Triggers and foreign keys come after the data, so loading fires nothing.
say "loading"
pg_restore -h /var/run/postgresql -U supabase_admin -d "$DB" -j "$JOBS" -L "$OUT.list" "$OUT" 2>&1 | grep -vE '^\s*$' > /data/restore.log
say "restore messages: $(grep -c 'error:' /data/restore.log)"
to -c "analyze" || say "analyze failed"
rm -rf "$OUT" "$OUT.list"
say "size $(to -At -c 'select pg_size_pretty(pg_database_size(current_database()))')"
echo "COPY DONE"
