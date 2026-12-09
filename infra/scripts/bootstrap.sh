#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# infra/scripts/bootstrap.sh — "where am I?" check for a new developer or agent session.
# Idempotent and read-only: checks that tools actually RUN (not just exist), then runs all gates.
# Never deletes or installs anything.   ✓ ok · ! attention (not blocking) · ✗ blocking
set -uo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$ROOT" || exit 1

bad=0
ok()   { printf '  ✓ %s\n' "$1"; }
warn() { printf '  ! %s — %s\n' "$1" "$2"; }
err()  { printf '  ✗ %s — %s\n' "$1" "$2"; bad=1; }

tool() {  # name, hint, required(1/0), version command…
  local name=$1 hint=$2 required=$3; shift 3
  local out
  if out=$("$@" 2>&1 | head -n 1) && [ -n "$out" ]; then
    ok "$name: $out"
  elif [ "$required" = 1 ]; then
    err "$name" "$hint"
  else
    warn "$name: not installed (needed from TODO P4)" "$hint"
  fi
}

# Pinned toolchains first on PATH (.node-version, packageManager, rust-toolchain.toml).
eval "$(python3 infra/scripts/toolchain.py env 2>/dev/null)" || true

echo "Tools"
tool python3 "install Python 3 (stdlib is enough for the gates)" 1 python3 --version
tool node "install Node.js (npm runs the entry points)" 1 node --version
tool npm "npm ships with Node.js; reinstall Node if it is missing" 1 npm --version
tool git "install git" 1 git --version
tool cargo "run: npm run toolchain:install (rustup + pinned Rust, user-level)" 1 cargo --version
tool pnpm "run: npm run toolchain:install (Corepack pnpm shim in .tools/bin)" 1 pnpm --version
if pins=$(python3 infra/scripts/toolchain.py check 2>&1); then
  ok "toolchain pins: $(printf '%s' "$pins" | sed 's/✓ //' | paste -sd ',' - | sed 's/,/, /g')"
else
  err "toolchain pins" "run: npm run toolchain:install"
  printf '%s\n' "$pins" | grep '✗' | sed 's/^/      /'
fi

echo "Repository"
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  ok "git work tree: $(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo detached)"
else
  err "git work tree" "run inside a clone of the repository"
fi
if [ -f package.json ]; then ok "package.json present"; else err "package.json" "restore the root manifest (entry points live there)"; fi
if [ -f backend/Cargo.toml ]; then ok "backend workspace present"; else warn "backend workspace absent" "created in TODO P4"; fi
if [ -f pnpm-workspace.yaml ]; then ok "client workspace present"; else warn "client workspace absent" "created in TODO P4"; fi
if [ -f .env.example ] && [ ! -f .env ]; then warn ".env missing" "copy .env.example to .env and fill local values"; fi

echo "Gates"
gate() {  # npm script, hint
  local out
  if out=$(npm run -s "$1" 2>&1); then
    ok "$1"
  else
    err "$1" "$2"
    printf '%s\n' "$out" | grep -E '✗|FAIL|Error' | head -n 15 | sed 's/^/      /'
  fi
}
gate docs:check "fix the listed D-codes; see docs/development/verification.md"
gate blueprint:check "never edit docs/blueprint/; record deviations as ADRs in docs/adr/"
gate invariants:check "remove the flagged file/dependency; the rule IDs map to AGENTS.md invariants"
gate ci:guard "workflows run only on [self-hosted, linux, towhom-ci]"
gate gates:test "a gate regressed; run the failing infra/scripts/test_*.py directly"

echo
if [ "$bad" -ne 0 ]; then
  echo "✗ bootstrap: blocking problems above"
  exit 1
fi
echo "✓ bootstrap: ready — next task: npm run next"
