#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# infra/deployment/backup_drill.sh — backup-restore drill (P16.02; ADR-0015, docs/self-hosting/deployment.md).
#
# Restores a backup into a scratch database, re-applies the live database's current replay set (tombstones,
# revocations, hard deletes made since the backup) and verifies that nothing deleted came back. Prints the elapsed
# time, the measured input for the proposed RTO (docs/operations/observability.md). Never touches the source
# beyond reading it.
#
# Environment:
#   SOURCE_DATABASE_URL   live database (superuser or BYPASSRLS role)                     required
#   SCRATCH_DATABASE_URL  fresh, empty database for the restore (superuser role)          required
#   TOWHOM_BACKUP_KEY_FILE  backup key (64 hex digits, mode 0600)                          required
#   BACKUP_FILE           backup to drill; unset → a new backup of the source is taken    optional
#   TOWHOM_BACKUP_BIN     towhom-backup binary (default: towhom-backup on PATH)          optional
# Exit: 0 PASS, 1 a step failed (the failing step is named), 2 missing configuration.
set -euo pipefail

bin=${TOWHOM_BACKUP_BIN:-towhom-backup}
for v in SOURCE_DATABASE_URL SCRATCH_DATABASE_URL TOWHOM_BACKUP_KEY_FILE; do
  if [ -z "${!v:-}" ]; then
    echo "FAIL backup drill — $v is not set" >&2
    exit 2
  fi
done
export TOWHOM_BACKUP_KEY_FILE

work=$(mktemp -d -t towhom-drill.XXXXXX)
trap 'rm -rf "$work"' EXIT
start=$SECONDS

step() {  # name, command…
  local name=$1; shift
  if ! "$@"; then
    echo "FAIL backup drill — step: $name" >&2
    exit 1
  fi
}

# The URL goes to the binary in its environment only (a shell function, never an argv of a child process).
db() {  # url, command…
  local url=$1; shift
  DATABASE_URL=$url "$@"
}

backup=${BACKUP_FILE:-}
if [ -z "$backup" ]; then
  backup=$work/backup.twb
  step create db "$SOURCE_DATABASE_URL" "$bin" create --out "$backup"
fi
step inspect "$bin" inspect --in "$backup"
step tombstones db "$SOURCE_DATABASE_URL" "$bin" tombstones --out "$work/replay.twb"
step restore db "$SCRATCH_DATABASE_URL" "$bin" restore --in "$backup" --replay "$work/replay.twb"
step verify db "$SCRATCH_DATABASE_URL" "$bin" verify --replay "$work/replay.twb"
echo "PASS backup drill — restore + replay + verify in $((SECONDS - start))s"
