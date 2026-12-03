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
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$ROOT"

if [ ! -d backend/bin/api ] && [ ! -f apps/client/package.json ]; then
  echo "SKIP smoke — no runnable app yet (wired in TODO P4)"
  exit 0
fi
if [ ! -f infra/smoke/run.sh ]; then
  echo "FAIL smoke — app exists but smoke is not wired (add infra/smoke/run.sh; TODO P4)"
  exit 1
fi

SMOKE_TMP=$(mktemp -d -t towhom-smoke.XXXXXX)
T3_RESOURCE=${T3_RESOURCE:-$(command -v t3-resource 2>/dev/null || echo "$HOME/.local/bin/t3-resource")}
STARTED=()   # "rm:<resource-id>" or "pid:<pid>"

# start_server NAME -- COMMAND ARGS…
# Long-lived servers go through the machine's resource manager when it exists (own systemd unit,
# cleaned with the thread); elsewhere (CI runner) they run as a child of this script and are killed
# on exit. Never nohup/setsid.
start_server() {
  local name=$1; shift
  [ "${1:-}" = "--" ] && shift
  if [ -x "$T3_RESOURCE" ]; then
    local out id
    out=$("$T3_RESOURCE" start --name "$name" --kind server -- "$@")
    id=$(python3 -c 'import json,sys; d=json.loads(sys.stdin.read()); print(d.get("id") or d.get("resource_id") or d.get("resource",{}).get("id",""))' <<<"$out")
    [ -n "$id" ] || { echo "FAIL smoke — could not read the resource id from: $out"; return 1; }
    STARTED+=("rm:$id")
    echo "started $name as resource $id"
  else
    "$@" >"$SMOKE_TMP/$name.log" 2>&1 &
    STARTED+=("pid:$!")
    echo "started $name as pid $! (log: $SMOKE_TMP/$name.log)"
  fi
}

stop_all() {
  local s
  for s in "${STARTED[@]:-}"; do
    case "$s" in
      rm:*) "$T3_RESOURCE" stop "${s#rm:}" >/dev/null 2>&1 || true ;;
      pid:*) kill "${s#pid:}" 2>/dev/null || true ;;
    esac
  done
  rm -rf "$SMOKE_TMP"
}
trap stop_all EXIT

# ── TODO P4: wire the smoke flow in infra/smoke/run.sh ─────────────────────────────────────
# run.sh is sourced here so it can use start_server / SMOKE_TMP. Expected shape:
#   start_server towhom-smoke -- cargo run --manifest-path backend/Cargo.toml -p api   # fake provider, local PostgreSQL
#   wait for http://127.0.0.1:<port>/health (bounded timeout)
#   drive the critical flow headlessly (sign-in → add fake-provider account → initial sync →
#   inbox lists messages → open reader → save a draft), assert results and exit codes
# No paid external call, no real account, no public publish: those are K4 items in TODO.md.
# ───────────────────────────────────────────────────────────────────────────────────────────
# shellcheck source=/dev/null
source infra/smoke/run.sh
echo "PASS smoke"
