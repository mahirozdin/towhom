#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# infra/scripts/verify.sh — layered verification entry point for ToWhom.
#   K1: npm run verify:task -- [paths…]   narrowest check for the current change
#   K2: npm run verify:batch              full local set (merge gate, together with verify:smoke)
#       npm run verify:batch -- rust      only the named lanes (gates, rust, client) — the CI jobs
# Output is deliberately short: one line per step (PASS/FAIL/SKIP) and, for a failing step,
# the last 40 log lines. Logs go to a mktemp -d directory (respects TMPDIR); kept only on failure.
# Contract: docs/development/verification.md
set -uo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$ROOT" || exit 1

mode=${1:-}
shift || true
[ "${1:-}" = "--" ] && shift

# Pinned toolchains (Node, pnpm, Rust) first on PATH; `npm run toolchain:check` proves the pins.
eval "$(python3 infra/scripts/toolchain.py env 2>/dev/null)" || true

logdir=$(mktemp -d -t towhom-verify.XXXXXX) || { echo "FAIL verify — cannot create a temp dir"; exit 1; }
start=$SECONDS

# Step results go to a per-lane file so lanes can run as parallel background jobs (batch mode):
#   $logdir/<lane>.summary  one PASS/FAIL/SKIP line per step, in step order
#   $logdir/<lane>.tails    the last 40 log lines of each failing step
lane=main
run() {
  local name=$1; shift
  local t0=$SECONDS log="$logdir/${name//[^a-zA-Z0-9]/_}.log"
  if "$@" >"$log" 2>&1; then
    echo "PASS $name ($((SECONDS - t0))s)" >>"$logdir/$lane.summary"
  else
    echo "FAIL $name ($((SECONDS - t0))s)" >>"$logdir/$lane.summary"
    { echo "── $name (last 40 lines) ──"; tail -n 40 "$log"; } >>"$logdir/$lane.tails"
  fi
}
skip() { echo "SKIP $1 — $2" >>"$logdir/$lane.summary"; }
broken() { echo "FAIL $1 — $2" >>"$logdir/$lane.summary"; }
have() { command -v "$1" >/dev/null 2>&1; }

# A component exists once its manifest exists; from then on a missing tool or script is a FAIL.
rust_present() { [ -f backend/Cargo.toml ]; }
ts_present() { [ -f pnpm-workspace.yaml ]; }
client_has_script() {  # $1 = script name in apps/client/package.json
  [ -f apps/client/package.json ] &&
    python3 -c 'import json,sys; sys.exit(0 if sys.argv[1] in (json.load(open("apps/client/package.json")).get("scripts") or {}) else 1)' "$1"
}

cargo_step() {  # name, cargo args…
  local name=$1; shift
  if ! rust_present; then skip "$name" "backend not present yet (TODO P4)"
  elif ! have cargo; then broken "$name" "backend/Cargo.toml exists but cargo is not installed"
  else run "$name" cargo "$@" --manifest-path backend/Cargo.toml "${CARGO_TAIL[@]}"; fi
}

pnpm_step() {  # script name in apps/client (run in every workspace package that has it)
  local s=$1
  if ! ts_present; then skip "pnpm $s" "client not present yet (TODO P4)"
  elif ! have pnpm; then broken "pnpm $s" "pnpm-workspace.yaml exists but pnpm is not installed"
  elif ! client_has_script "$s"; then broken "pnpm $s" "apps/client/package.json has no \"$s\" script"
  else run "pnpm $s" pnpm -r run "$s"; fi
}

case "$mode" in
  task)
    if ! changed=$( { git diff --name-only HEAD; git ls-files --others --exclude-standard; } 2>/dev/null | sort -u); then
      changed=$(git ls-files -co --exclude-standard)
    fi
    all=$(printf '%s\n' "$changed" "$@" | sed '/^$/d' | sort -u)
    grep -q '\.md$' <<<"$all" && run "docs:check" npm run -s docs:check
    grep -q '^docs/blueprint/' <<<"$all" && run "blueprint:check" npm run -s blueprint:check
    grep -q '^infra/scripts/' <<<"$all" && run "gates:test" npm run -s gates:test
    grep -q '^\.github/' <<<"$all" && run "ci:guard" npm run -s ci:guard
    grep -qE '^(contracts/|apps/client/src/generated/|backend/crates/server-api/src/generated\.rs$|infra/scripts/openapi_gen\.py$)' <<<"$all" &&
      run "contracts:check" npm run -s contracts:check
    grep -qE '^(apps/client/src/i18n/locales/|infra/scripts/i18n_check\.py$)' <<<"$all" &&
      run "i18n:check" npm run -s i18n:check
    grep -qE '(^|/)(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|Cargo\.toml|Cargo\.lock)$|^infra/supply-chain\.json$|^infra/scripts/supply_chain\.py$' <<<"$all" &&
      run "lockfiles:check" npm run -s lockfiles:check
    grep -qE '(^|/)(package-lock\.json|pnpm-lock\.yaml|Cargo\.lock)$|^tools/license-audit/' <<<"$all" &&
      run "license:audit" npm run -s license:audit
    run "invariants:check" npm run -s invariants:check
    run "arch:check" npm run -s arch:check  # I-05/I-11 crate graph + client features (P4.11), cheap → always
    if [ $# -eq 0 ]; then
      skip "narrow test" "no paths given (npm run verify:task -- <path>)"
    fi
    for p in "$@"; do
      case "$p" in
        backend/crates/*|backend/bin/*)  # package name = directory name (backend/README.md)
          crate=${p#backend/*/}; crate=${crate%%/*}
          if ! rust_present; then skip "cargo test -p $crate" "backend not present yet (TODO P4)"
          elif ! have cargo; then broken "cargo test -p $crate" "cargo is not installed"
          else run "cargo test -p $crate" cargo test --manifest-path backend/Cargo.toml -p "$crate"; fi ;;
        apps/client/*)
          rel=${p#apps/client/}
          if ! ts_present || [ ! -f apps/client/package.json ]; then skip "client test $rel" "client not present yet (TODO P4)"
          elif ! have pnpm; then broken "client test $rel" "pnpm is not installed"
          elif ! client_has_script test; then broken "client test $rel" "apps/client/package.json has no \"test\" script"
          else run "client test $rel" pnpm --filter client test -- "$rel"; fi ;;
        apps/shell-*/*)  # a shell package (P6.08): its own "test" script in the pnpm workspace
          pkg=${p#apps/}; pkg=${pkg%%/*}
          if ! ts_present || [ ! -f "apps/$pkg/package.json" ]; then broken "shell test $pkg" "apps/$pkg/package.json does not exist"
          elif ! have pnpm; then broken "shell test $pkg" "pnpm is not installed"
          elif ! python3 -c 'import json,sys; sys.exit(0 if "test" in (json.load(open(sys.argv[1])).get("scripts") or {}) else 1)' "apps/$pkg/package.json" 2>/dev/null; then
            broken "shell test $pkg" "apps/$pkg/package.json has no \"test\" script"
          else run "shell test $pkg" pnpm --filter "$pkg" run test; fi ;;
        spikes/*|tools/*)  # a spike or repo tool: its own package.json "test" script
          top=${p%%/*}; spike=${p#*/}; spike=$top/${spike%%/*}; kind=${top%s}
          if [ ! -d "$spike" ]; then broken "$kind test $spike" "$spike does not exist"
          elif ! python3 -c 'import json,sys; sys.exit(0 if "test" in (json.load(open(sys.argv[1])).get("scripts") or {}) else 1)' "$spike/package.json" 2>/dev/null; then
            broken "$kind test $spike" "$spike/package.json has no \"test\" script"
          else run "$kind test $spike" npm --prefix "$spike" run -s test; fi ;;
        *) : ;;  # docs/infra paths are covered by the gates above
      esac
    done
    ;;
  batch)
    # Three independent lanes run in parallel; inside a lane the steps run in order. Budget ≤ ~10 min
    # (VERIFY_BUDGET_S, default 600): an overrun prints OVER BUDGET and becomes a chore(test) TODO task.
    lane_gates() {
      run "docs:check" npm run -s docs:check
      run "blueprint:check" npm run -s blueprint:check
      run "invariants:check" npm run -s invariants:check
      run "arch:check" npm run -s arch:check            # I-05/I-11: crate graph + client feature boundaries (P4.11)
      run "ci:guard" npm run -s ci:guard
      run "gates:test" npm run -s gates:test
      run "contracts:check" npm run -s contracts:check  # I-16: contract lint + regenerate-and-diff of both clients
      run "i18n:check" npm run -s i18n:check            # I-14: EN/TR key parity, non-empty values, placeholders
      run "lockfiles:check" npm run -s lockfiles:check  # I-13: lockfiles present, tracked and in sync (P4.10)
      run "vulns:check" npm run -s vulns:check          # I-13: no known advisory (OSV) in a locked package (P4.10)
      run "license-audit test" npm --prefix tools/license-audit run -s test  # I-13: the audit's own red proofs
    }
    lane_rust() {  # clippy and test share target/, so they stay sequential; cargo test runs tests in parallel threads
      CARGO_TAIL=(--all -- --check);                         cargo_step "cargo fmt --check" fmt
      # --locked: a Cargo.lock that does not match the manifests fails instead of being rewritten (P4.10)
      CARGO_TAIL=(--locked --workspace --all-targets -- -D warnings); cargo_step "cargo clippy" clippy
      CARGO_TAIL=(--locked --workspace);                              cargo_step "cargo test" test
    }
    lane_client() {  # fresh checkout → frozen install first; vitest runs files in worker threads (vite.config.ts)
      if ! ts_present; then skip "pnpm install" "client not present yet (TODO P4)"
      elif ! have pnpm; then broken "pnpm install" "pnpm-workspace.yaml exists but pnpm is not installed"
      else run "pnpm install" pnpm install --frozen-lockfile --prefer-offline; fi
      run "license:audit" npm run -s license:audit  # I-13: needs node_modules for pnpm licenses (P4.10)
      for s in lint typecheck test build; do pnpm_step "$s"; done
      if ts_present; then run "bundle:check" npm run -s bundle:check; fi  # §16.1 entry bundle budget (P4.10)
    }
    lanes=(gates rust client)
    if [ $# -gt 0 ]; then  # `batch rust` runs only the named lanes (one CI job per lane, P4.12)
      for l in "$@"; do
        case " ${lanes[*]} " in *" $l "*) ;; *) echo "unknown lane: $l (lanes: ${lanes[*]})" >&2; rm -rf "$logdir"; exit 2 ;; esac
      done
      lanes=("$@")
    fi
    pids=()
    for l in "${lanes[@]}"; do ( lane=$l; "lane_$l" ) & pids+=($!); done
    wait "${pids[@]}"
    ;;
  *)
    echo "usage: verify.sh task [paths…] | batch [gates|rust|client…]" >&2
    rm -rf "$logdir"
    exit 2
    ;;
esac

order=(main)
[ "$mode" = batch ] && order=(main "${lanes[@]}")
for l in "${order[@]}"; do [ -f "$logdir/$l.tails" ] && cat "$logdir/$l.tails"; done
for l in "${order[@]}"; do [ -f "$logdir/$l.summary" ] && cat "$logdir/$l.summary"; done
fail=0
grep -qs '^FAIL' "$logdir"/*.summary && fail=1
if [ "$mode" = batch ]; then
  total=$((SECONDS - start)) budget=${VERIFY_BUDGET_S:-600}
  echo "TOTAL verify:batch ${total}s (budget ${budget}s)"
  [ "$total" -gt "$budget" ] &&
    echo "OVER BUDGET verify:batch ${total}s > ${budget}s — parallelize, and record a chore(test) TODO task"
fi
if [ "$fail" -ne 0 ]; then
  echo "logs: $logdir"
else
  rm -rf "$logdir"
fi
exit "$fail"
