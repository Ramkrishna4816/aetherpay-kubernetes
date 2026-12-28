#!/bin/sh
# Writes a verified custom-format dump daily and keeps the newest ones. Pass "once" for a single backup.
set -eu
umask 077
keep=${BACKUP_KEEP:-14}

backup() {
  target="/backups/${PGDATABASE}-$(date -u +%Y%m%dT%H%M%SZ).dump"
  trap 'rm -f -- "$target.partial"' EXIT
  pg_dump --format=custom --file="$target.partial"
  pg_restore --list "$target.partial" >/dev/null
  mv "$target.partial" "$target"
  printf '%s\n' "Backup written: $target"
  ls -1t /backups/"$PGDATABASE"-*.dump | tail -n "+$((keep + 1))" | while IFS= read -r old; do rm -- "$old"; done
}

if [ "${1:-}" = once ]; then backup; exit; fi
while :; do
  # A separate shell, because "set -e" is ignored inside an "if" condition.
  if sh "$0" once; then sleep 86400 & else printf '%s\n' 'Backup failed. Retrying in 10 minutes.' >&2; sleep 600 & fi
  wait $!
done
