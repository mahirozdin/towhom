#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# infra/deployment/backup_drill.sh — restore-with-purge drill (P16.02, P17.04; ADR-0015,
# docs/self-hosting/deployment.md).
#
# Restores a backup into a scratch database, re-applies the live database's current replay set (tombstones,
# revocations, hard deletes and deletion requests made since the backup) and verifies that nothing deleted came
# back. Measures and checks the proposed RPO/RTO (docs/operations/observability.md):
#   RPO = replay capture − backup capture: what a restore of this backup loses (everything but deletions, which
#         the replay set carries);
#   RTO = wall time of inspect + restore + replay + verify.
# Never touches the source beyond reading it. Output is counts and times only.
#
# Environment:
#   SOURCE_DATABASE_URL   live database (superuser or BYPASSRLS role)                     required
#   SCRATCH_DATABASE_URL  fresh, empty database for the restore (superuser role)          required
#   TOWHOM_BACKUP_KEY_FILE  backup key (64 hex digits, mode 0600)                          required
#   BACKUP_FILE           backup to drill; unset → a new backup of the source is taken    optional
#   TOWHOM_BACKUP_BIN     towhom-backup binary (default: towhom-backup on PATH)          optional
#   DRILL_RPO_TARGET_S    RPO target in seconds (default 3600, 1 h [PROPOSED])            optional
#   DRILL_RTO_TARGET_S    RTO target in seconds (default 14400, 4 h [PROPOSED])           optional
# Exit: 0 PASS, 1 a step failed (the failing step is named) or a target was missed, 2 missing configuration.
set -euo pipefail

# PostgreSQL timestamp text ("2026-12-19 10:00:00.012345+00", fraction optional) → ms since the epoch.
# `date` reads whole seconds only: some implementations (uutils) parse the fraction as a number and drop its
# leading zeros (".05" → 500 ms), so the milliseconds are cut from the digits here.
ts_ms() {
  local re='^([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2})(\.([0-9]+))?([+-][0-9]{2}(:?[0-9]{2})?)$'
  local s frac
  [[ $1 =~ $re ]] || return 1
  s=$(date -u -d "${BASH_REMATCH[1]}${BASH_REMATCH[4]}" +%s) || return 1
  frac=${BASH_REMATCH[3]}000
  echo $((s * 1000 + 10#${frac:0:3}))
}

# Wall clock in ms since the epoch, from bash itself: `date +%s%3N` reads the seconds and the fraction at
# different instants in some implementations (uutils) and steps back by up to a second.
# Bash before 5.0 has no EPOCHREALTIME: whole seconds then (the RTO is within a second of the real one, and the
# target check allows for that second).
now_ms() {
  local t=${EPOCHREALTIME:-}
  if [ -z "$t" ]; then
    t=$(date +%s) || return 1
    echo $((t * 1000))
    return 0
  fi
  t=${t/[.,]/}
  echo $((10#$t / 1000))
}

# Sourced (the drill test checks the parser and the clock): define the functions only.
if [[ ${BASH_SOURCE[0]} != "$0" ]]; then
  return 0
fi

bin=${TOWHOM_BACKUP_BIN:-towhom-backup}
for v in SOURCE_DATABASE_URL SCRATCH_DATABASE_URL TOWHOM_BACKUP_KEY_FILE; do
  if [ -z "${!v:-}" ]; then
    echo "FAIL backup drill — $v is not set" >&2
    exit 2
  fi
done
rpo_target=${DRILL_RPO_TARGET_S:-3600}
rto_target=${DRILL_RTO_TARGET_S:-14400}
for v in rpo_target rto_target; do
  if ! [[ ${!v} =~ ^[0-9]+$ ]]; then
    echo "FAIL backup drill — ${v%_target} target is not a whole number of seconds" >&2
    exit 2
  fi
done
export TOWHOM_BACKUP_KEY_FILE

work=$(mktemp -d -t towhom-drill.XXXXXX)
trap 'rm -rf "$work"' EXIT
start=$SECONDS

step() {  # name, command…
  local name=$1; shift
  if ! "$@" >"$work/out"; then
    echo "FAIL backup drill — step: $name" >&2
    exit 1
  fi
  cat "$work/out"
}


# Snapshot time of the last step's summary ("…, captured <timestamp>: …") in ms since the epoch.
captured_ms() {
  local ts
  ts=$(sed -n 's/.*, captured \(.*\): [0-9]* tables.*/\1/p' "$work/out" | head -n 1)
  if [ -z "$ts" ] || ! ts_ms "$ts"; then
    echo "FAIL backup drill — no snapshot time in the summary" >&2
    exit 1
  fi
}

seconds() { printf '%d.%03d' $(($1 / 1000)) $(($1 % 1000)); }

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
step tombstones db "$SOURCE_DATABASE_URL" "$bin" tombstones --out "$work/replay.twb"
replay_ms=$(captured_ms)
recovery=$(now_ms)
step inspect "$bin" inspect --in "$backup"
backup_ms=$(captured_ms)
step restore db "$SCRATCH_DATABASE_URL" "$bin" restore --in "$backup" --replay "$work/replay.twb"
step verify db "$SCRATCH_DATABASE_URL" "$bin" verify --replay "$work/replay.twb"
rto_ms=$(($(now_ms) - recovery))
rpo_ms=$((replay_ms - backup_ms))
echo "drill rpo_ms=$rpo_ms rto_ms=$rto_ms rpo_target_s=$rpo_target rto_target_s=$rto_target"
miss=0
if [ "$rpo_ms" -gt $((rpo_target * 1000)) ]; then
  echo "FAIL backup drill — RPO $(seconds "$rpo_ms")s over the ${rpo_target}s target: back up more often" >&2
  miss=1
fi
# Whole-second clock: the real RTO is under one second more than the reading, so only that bound can pass.
rto_margin_ms=0
rto_note=
if [ -z "${EPOCHREALTIME:-}" ]; then
  rto_margin_ms=1000
  rto_note=" (whole-second clock: up to 1s more)"
fi
if [ $((rto_ms + rto_margin_ms)) -gt $((rto_target * 1000)) ]; then
  echo "FAIL backup drill — RTO $(seconds "$rto_ms")s$rto_note over the ${rto_target}s target" >&2
  miss=1
fi
[ "$miss" -eq 0 ] || exit 1
echo "PASS backup drill — restore + replay + verify in $((SECONDS - start))s;" \
  "RPO $(seconds "$rpo_ms")s (target ${rpo_target}s), RTO $(seconds "$rto_ms")s$rto_note (target ${rto_target}s)"
