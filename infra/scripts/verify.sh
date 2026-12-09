#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# infra/scripts/verify.sh — layered verification entry point for ToWhom.
#   K1: npm run verify:task -- [paths…]   narrowest check for the current change
#   K2: npm run verify:batch              full local set (merge gate, together with verify:smoke)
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

fail=0
summary=()
logdir=$(mktemp -d -t towhom-verify.XXXXXX) || { echo "FAIL verify — cannot create a temp dir"; exit 1; }

run() {
  local name=$1; shift
  local t0=$SECONDS log="$logdir/${name//[^a-zA-Z0-9]/_}.log"
  if "$@" >"$log" 2>&1; then
    summary+=("PASS $name ($((SECONDS - t0))s)")
  else
    summary+=("FAIL $name ($((SECONDS - t0))s)")
    fail=1
    echo "── $name (last 40 lines) ──"
    tail -n 40 "$log"
  fi
}
skip() { summary+=("SKIP $1 — $2"); }
broken() { summary+=("FAIL $1 — $2"); fail=1; }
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
    run "invariants:check" npm run -s invariants:check
    if [ $# -eq 0 ]; then
      skip "narrow test" "no paths given (npm run verify:task -- <path>)"
    fi
    for p in "$@"; do
      case "$p" in
        backend/crates/*)
          crate=${p#backend/crates/}; crate=${crate%%/*}
          if ! rust_present; then skip "cargo test -p $crate" "backend not present yet (TODO P4)"
          elif ! have cargo; then broken "cargo test -p $crate" "cargo is not installed"
          else run "cargo test -p $crate" cargo test --manifest-path backend/Cargo.toml -p "$crate"; fi ;;
        apps/client/*)
          rel=${p#apps/client/}
          if ! ts_present || [ ! -f apps/client/package.json ]; then skip "client test $rel" "client not present yet (TODO P4)"
          elif ! have pnpm; then broken "client test $rel" "pnpm is not installed"
          elif ! client_has_script test; then broken "client test $rel" "apps/client/package.json has no \"test\" script"
          else run "client test $rel" pnpm --filter client test -- "$rel"; fi ;;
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
    run "docs:check" npm run -s docs:check
    run "blueprint:check" npm run -s blueprint:check
    run "invariants:check" npm run -s invariants:check
    run "ci:guard" npm run -s ci:guard
    run "gates:test" npm run -s gates:test
    CARGO_TAIL=(--all -- --check);                cargo_step "cargo fmt --check" fmt
    CARGO_TAIL=(--workspace --all-targets -- -D warnings); cargo_step "cargo clippy" clippy
    CARGO_TAIL=(--workspace);                      cargo_step "cargo test" test
    for s in lint typecheck test build; do pnpm_step "$s"; done
    ;;
  *)
    echo "usage: verify.sh task [paths…] | batch" >&2
    rm -rf "$logdir"
    exit 2
    ;;
esac

printf '%s\n' "${summary[@]}"
if [ "$fail" -ne 0 ]; then
  echo "logs: $logdir"
else
  rm -rf "$logdir"
fi
exit "$fail"
