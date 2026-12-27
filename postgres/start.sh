#!/bin/bash
# Starts Postgres with its data on the mounted disk. With arguments, runs those instead (one-off jobs).
set -e
if [ $# -gt 0 ]; then exec "$@"; fi
: "${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD}"
mkdir -p "$PGDATA"
chown postgres:postgres "$(dirname "$PGDATA")"  # the copy writes its files next to the data
docker-entrypoint.sh postgres -D /etc/postgresql \
  -c "data_directory=$PGDATA" \
  -c "shared_buffers=${PG_SHARED_BUFFERS:-1GB}" \
  -c "effective_cache_size=${PG_EFFECTIVE_CACHE:-2500MB}" \
  -c "maintenance_work_mem=${PG_MAINTENANCE_MEM:-256MB}" \
  -c "max_connections=${PG_MAX_CONNECTIONS:-200}" \
  -c "max_locks_per_transaction=${PG_MAX_LOCKS:-1024}" \
  -c "max_wal_size=${PG_MAX_WAL:-4GB}" \
  -c "wal_level=logical" \
  -c "cron.launch_active_jobs=${PG_CRON_ACTIVE:-on}" &
# Postgres must not be the container's first process. That one inherits every stray helper, and Postgres takes a helper
# that ends with an error for a crash of its own and restarts everything. This shell inherits them instead.
db=$!
# A backup every night at BACKUP_HOUR (UTC), the last three kept. Restore one with pg_restore into an empty database.
if [ -n "${BACKUP_HOUR:-}" ]; then
  nightly() {
    export PGPASSWORD="$POSTGRES_PASSWORD"
    local dir=/data/backup day file
    mkdir -p "$dir"; chown postgres "$dir"
    while sleep 60; do
      day=$(date -u +%F); file="$dir/$day.dump"
      [ "$(date -u +%H)" = "$BACKUP_HOUR" ] && [ ! -e "$file" ] || continue
      if pg_dump -h /var/run/postgresql -U supabase_admin -d postgres -Fc -Z lz4:1 -N cron -N net -N realtime -N _realtime -f "$file.part" && mv "$file.part" "$file"; then
        echo "[backup] $day done, $(du -h "$file" | cut -f1)"
        ls -1 "$dir"/????-??-??.dump | head -n -3 | xargs -r rm -f
      else
        echo "[backup] $day FAILED"; rm -f "$file.part"
      fi
    done
  }
  nightly &
fi
trap 'kill -INT $db' TERM INT  # a fast, clean stop
while kill -0 $db 2>/dev/null; do wait $db && code=0 || code=$?; done
exit $code
