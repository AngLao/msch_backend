#!/bin/sh
set -eu

BACKUP_DIR="${BACKUP_DIR:-/backups}"
BACKUP_INTERVAL_SECONDS="${BACKUP_INTERVAL_SECONDS:-43200}"
BACKUP_KEEP="${BACKUP_KEEP:-3}"
DB_NAME="${PGDATABASE:-moshang}"

case "$BACKUP_KEEP" in
  ''|*[!0-9]*)
    echo "BACKUP_KEEP must be a positive integer" >&2
    exit 1
    ;;
esac
if [ "$BACKUP_KEEP" -lt 1 ]; then
  echo "BACKUP_KEEP must be at least 1" >&2
  exit 1
fi

umask 077
mkdir -p "$BACKUP_DIR"

SLEEP_PID=""
log() {
  printf '%s [backup] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

stop() {
  if [ -n "$SLEEP_PID" ]; then
    kill "$SLEEP_PID" 2>/dev/null || true
  fi
  log "stopping"
  exit 0
}

trap stop TERM INT

prune() {
  kept=0
  for file in $(ls -1 "$BACKUP_DIR/$DB_NAME"-*.dump 2>/dev/null | sort -r); do
    kept=$((kept + 1))
    if [ "$kept" -gt "$BACKUP_KEEP" ]; then
      rm -f -- "$file"
      log "removed expired backup $(basename "$file")"
    fi
  done
}

backup_once() {
  timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
  tmp="$BACKUP_DIR/.$DB_NAME-$timestamp.dump.tmp"
  target="$BACKUP_DIR/$DB_NAME-$timestamp.dump"
  log "starting backup of database $DB_NAME"
  if ! pg_dump -Fc -f "$tmp" "$DB_NAME"; then
    rm -f -- "$tmp"
    log "database backup failed"
    return 1
  fi
  if ! pg_restore --list "$tmp" >/dev/null 2>&1; then
    rm -f -- "$tmp"
    log "database backup verification failed"
    return 1
  fi
  chmod 600 "$tmp"
  mv -f -- "$tmp" "$target"
  log "backup completed: $(basename "$target") ($(wc -c < "$target") bytes)"
  prune
  return 0
}

if [ "${1:-}" = "--once" ]; then
  backup_once
  exit $?
fi

while true; do
  backup_once || log "keeping previous backups after failure"
  sleep "$BACKUP_INTERVAL_SECONDS" &
  SLEEP_PID=$!
  wait "$SLEEP_PID" || true
  SLEEP_PID=""
done
