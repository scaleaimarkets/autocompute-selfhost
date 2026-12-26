#!/bin/bash
# Starts Postgres with its data on the mounted disk. With arguments, runs those instead (one-off jobs).
set -e
if [ $# -gt 0 ]; then exec "$@"; fi
: "${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD}"
mkdir -p "$PGDATA"
chown postgres:postgres "$(dirname "$PGDATA")"  # the copy writes its files next to the data
exec docker-entrypoint.sh postgres -D /etc/postgresql \
  -c "data_directory=$PGDATA" \
  -c "shared_buffers=${PG_SHARED_BUFFERS:-1GB}" \
  -c "effective_cache_size=${PG_EFFECTIVE_CACHE:-2500MB}" \
  -c "maintenance_work_mem=${PG_MAINTENANCE_MEM:-256MB}" \
  -c "max_connections=${PG_MAX_CONNECTIONS:-200}" \
  -c "max_wal_size=${PG_MAX_WAL:-4GB}" \
  -c "wal_level=logical" \
  -c "cron.launch_active_jobs=${PG_CRON_ACTIVE:-on}"
