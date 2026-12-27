#!/bin/sh
# While FILES_FROM is set, files the database lists but the disk lacks are fetched from there in the background.
[ -n "$FILES_FROM" ] && (while true; do node /app/fetch-files.cjs || true; sleep 60; done) &
unset FILES_FROM_KEY
exec node "${STORAGE_ENTRY:-dist/start/server.js}"
