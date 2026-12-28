#!/bin/sh
# Copies database dumps to an encrypted restic repository on another machine or provider.
set -eu
: "${RESTIC_REPOSITORY:?Set RESTIC_REPOSITORY}"
: "${RESTIC_PASSWORD_FILE:?Set RESTIC_PASSWORD_FILE}"
directory=${AETHERPAY_BACKUP_DIR:-/var/backups/aetherpay}

# Fail loudly instead of copying stale files if the daily dump has stopped.
if [ -z "$(find "$directory" -name '*.dump' -mmin -1560 | head -n 1)" ]; then
  printf '%s\n' "No database dump newer than 26 hours in $directory." >&2
  exit 1
fi
restic backup --tag aetherpay --exclude '*.partial' "$directory"
restic forget --tag aetherpay --keep-daily 14 --keep-weekly 8 --keep-monthly 6 --prune
restic check --read-data-subset=5%
