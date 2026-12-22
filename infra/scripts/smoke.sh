#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# infra/scripts/smoke.sh — phase-end run test (K2, `npm run verify:smoke`).
# Start the real app → drive one end-to-end flow → stop it. Deterministic script, not an agent
# driving a browser by hand. Contract: docs/development/verification.md
#
# States:
#   no runnable app (neither backend/bin/api nor apps/client/package.json) → SKIP, exit 0
#   app exists but infra/smoke/run.sh is missing                         → FAIL, exit 1
#     (prevents a permanent fake gate: once there is an app, smoke must be wired)
#   app exists and smoke is wired                                       → run it, exit with its status
#
# Modes: `npm run verify:smoke` runs infra/smoke/run.sh, the phase-end gate
# (all scenarios); `-- --since <sha>` only those whose inputs changed since <sha> (affected.py, P17.26: the phase gate, as
# verify:batch --since; no --since in the nightly and release runs). `npm run verify:smoke -- mobile` runs
# infra/smoke/mobile.sh instead: the optional Android journey on a booted emulator or connected phone (P12.14,
# ADR-0023); it FAILs with the reason when no device is ready and is never part of the default run or a merge gate.
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$ROOT"

if [ ! -d backend/bin/api ] && [ ! -f apps/client/package.json ]; then
  echo "SKIP smoke — no runnable app yet (wired in TODO P4)"
  exit 0
fi
[ "${1:-}" = "--" ] && shift
MODE=${1:-}
SINCE=""
SMOKE_SCOPE="app corpus surfaces bench selfhost"  # affected.py SMOKE_ORDER
case "$MODE" in
  "") FLOW=infra/smoke/run.sh ;;
  --since | --since=*)
    FLOW=infra/smoke/run.sh
    SINCE=${MODE#--since}; SINCE=${SINCE#=}; SINCE=${SINCE:-${2:-}}
    [ -n "$SINCE" ] || { echo "FAIL smoke — --since needs a commit"; exit 1; } ;;
  mobile) FLOW=infra/smoke/mobile.sh ;;
  *) echo "FAIL smoke — unknown mode '$MODE' (usage: verify:smoke [--since <sha> | mobile])"; exit 1 ;;
esac
if [ ! -f "$FLOW" ]; then
  echo "FAIL smoke — app exists but smoke is not wired (add $FLOW; TODO P4 / P12.14)"
  exit 1
fi

if [ -n "$SINCE" ]; then
  # the scope counts only when affected.py answered it; anything else runs every scenario
  if aff=$(python3 infra/scripts/affected.py --since "$SINCE" 2>/dev/null) && grep -q '^AFF_SMOKE=' <<<"$aff"; then
    SMOKE_SCOPE=$(eval "$aff"; echo "$AFF_SMOKE")
  fi
  if [ -z "$SMOKE_SCOPE" ]; then
    echo "SKIP smoke — nothing it runs changed since ${SINCE:0:12}"
    exit 0
  fi
  echo "SCOPE smoke since ${SINCE:0:12}: $SMOKE_SCOPE"
fi

SMOKE_TMP=$(mktemp -d -t towhom-smoke.XXXXXX)
T3_RESOURCE=${T3_RESOURCE:-$(command -v t3-resource 2>/dev/null || echo "$HOME/.local/bin/t3-resource")}
STARTED=()   # "<name>=rm:<resource-id>" or "<name>=pid:<pid>"; a stopped server is removed

# start_server NAME -- COMMAND ARGS…
# Long-lived servers go through the machine's resource manager when it exists (own systemd unit,
# cleaned with the thread); elsewhere (CI runner) they run as a child of this script and are killed
# on exit. Never nohup/setsid. Use absolute paths: the resource manager starts the unit in --cwd $ROOT.
start_server() {
  local name=$1; shift
  [ "${1:-}" = "--" ] && shift
  if [ -x "$T3_RESOURCE" ] && [ -z "${SMOKE_NO_RESOURCE_MANAGER:-}" ]; then
    local out id
    out=$("$T3_RESOURCE" start --name "$name" --kind server --cwd "$ROOT" -- "$@")
    id=$(python3 -c 'import json,sys; d=json.loads(sys.stdin.read()); print(d.get("id") or d.get("resource_id") or d.get("resource",{}).get("id",""))' <<<"$out")
    [ -n "$id" ] || { echo "FAIL smoke — could not read the resource id from: $out"; return 1; }
    STARTED+=("$name=rm:$id")
    echo "started $name as resource $id"
  else
    "$@" >"$SMOKE_TMP/$name.log" 2>&1 &
    STARTED+=("$name=pid:$!")
    echo "started $name as pid $! (log: $SMOKE_TMP/$name.log)"
  fi
}

_stop_one() {  # "<name>=rm:<id>" | "<name>=pid:<pid>"
  local h=${1#*=}
  case "$h" in
    rm:*) "$T3_RESOURCE" stop "${h#rm:}" >/dev/null 2>&1 || true ;;
    pid:*) kill "${h#pid:}" 2>/dev/null || true; wait "${h#pid:}" 2>/dev/null || true ;;
  esac
}

# stop_server NAME — stop one server now (e.g. to prove the flow fails without it).
stop_server() {
  local s keep=()
  for s in "${STARTED[@]:-}"; do
    [ -z "$s" ] && continue
    if [ "${s%%=*}" = "$1" ]; then _stop_one "$s"; else keep+=("$s"); fi
  done
  STARTED=("${keep[@]:-}")
}

# server_logs NAME — print the last log lines of a server (for a failure report).
server_logs() {
  local s h
  for s in "${STARTED[@]:-}"; do
    [ "${s%%=*}" = "$1" ] || continue
    h=${s#*=}
    echo "── $1 log (last 40 lines) ──"
    case "$h" in
      rm:*) "$T3_RESOURCE" logs --lines 40 "${h#rm:}" 2>&1 || true ;;
      pid:*) tail -n 40 "$SMOKE_TMP/$1.log" 2>/dev/null || true ;;
    esac
  done
}

# start_lane NAME COMMAND… — run a command or function of the flow in the background, in its own process group, output in
# `lane_log NAME`; wait_lane NAME — its exit status. The exit trap ends the lanes still running.
declare -A LANES=()
lane_log() { echo "$SMOKE_TMP/lane-$1.log"; }
start_lane() {
  local name=$1; shift
  set -m
  ("$@") >"$(lane_log "$name")" 2>&1 &
  LANES[$name]=$!
  set +m
}
wait_lane() {
  local rc=0
  wait "${LANES[$1]}" || rc=$?
  unset "LANES[$1]"
  return "$rc"
}
stop_lanes() {  # TERM, up to 60 s to clean up (the self-host stack's `down -v`), then KILL
  local pid _
  for pid in "${LANES[@]}"; do kill -TERM -- "-$pid" 2>/dev/null || true; done
  for pid in "${LANES[@]}"; do
    for _ in $(seq 1 300); do kill -0 -- "-$pid" 2>/dev/null || break; sleep 0.2; done
    kill -KILL -- "-$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
}

stop_all() {
  local s
  stop_lanes
  for s in "${STARTED[@]:-}"; do [ -n "$s" ] && _stop_one "$s"; done
  rm -rf "$SMOKE_TMP"
}
trap stop_all EXIT

# The flow lives in infra/smoke/run.sh (P4.05) or infra/smoke/mobile.sh (P12.14); it is sourced so it can use start_server, stop_server,
# server_logs and SMOKE_TMP, and must `exit 1` (or return non-zero) on any failure.
# No paid external call, no real account, no public publish: those are K4 items in TODO.md.
# shellcheck source=/dev/null
source "$FLOW" || { echo "FAIL smoke"; exit 1; }
echo "TOTAL verify:smoke ${SECONDS}s"
echo "PASS smoke"
