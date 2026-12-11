#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# infra/scripts/bootstrap.sh — set up a fresh checkout (or a new agent session) and say where it stands.
#   bash infra/scripts/bootstrap.sh                  tools → dependencies → .env → dev services → gates
#   bash infra/scripts/bootstrap.sh --no-services    the same without Docker (CI jobs)
#   bash infra/scripts/bootstrap.sh --check          read-only: installs, writes and starts nothing
# Idempotent: dependencies install from the frozen lockfiles, `.env` is rendered once from `.env.example`
# (dev_env.py never changes an existing line), `docker compose up -d --wait` is a no-op on a running stack.
# Never deletes anything and never installs a toolchain (that is `npm run toolchain:install`).
# Output: ✓ ok · ! attention (not blocking) · ✗ blocking (exit 1). Contract: docs/development/commands.md
set -uo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$ROOT" || exit 1

check=0 services=1
for arg in "$@"; do
  case "$arg" in
    --check) check=1 ;;
    --no-services) services=0 ;;
    *) echo "usage: bootstrap.sh [--check] [--no-services]" >&2; exit 2 ;;
  esac
done

bad=0
ok()   { printf '  ✓ %s\n' "$1"; }
warn() { printf '  ! %s — %s\n' "$1" "$2"; }
err()  { printf '  ✗ %s — %s\n' "$1" "$2"; bad=1; }
have() { command -v "$1" >/dev/null 2>&1; }
show() { printf '%s\n' "$1" | tail -n 15 | sed 's/^/      /'; }

# The verdict is the tool's own exit status: `command -v` first (a missing tool never reaches the shell's
# "command not found" text), then the full version output is captured (no pipe, so no SIGPIPE under
# pipefail) and only its first line is shown.
tool() {  # name, hint, required(1/0), version command…
  local name=$1 hint=$2 required=$3; shift 3
  local out=
  if have "$1" && out=$("$@" 2>&1) && out=${out%%$'\n'*} && [ -n "$out" ]; then
    ok "$name: $out"
  elif [ "$required" = 1 ]; then
    err "$name" "$hint"
  else
    warn "$name: not installed" "$hint"
  fi
}

# step NAME HINT COMMAND… — run a setup command; ✓ on success, ✗ with the output tail on failure.
step() {
  local name=$1 hint=$2 out; shift 2
  if out=$("$@" 2>&1); then ok "$name"; else err "$name" "$hint"; show "$out"; fi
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

echo "Dependencies"
if [ ! -f pnpm-workspace.yaml ]; then
  warn "client workspace absent" "created in TODO P4"
elif [ "$check" = 1 ]; then
  if [ -f node_modules/.modules.yaml ]; then ok "client dependencies installed"
  else warn "client dependencies" "not installed — run: bash infra/scripts/bootstrap.sh"; fi
elif have pnpm; then
  step "client dependencies (pnpm install --frozen-lockfile)" \
    "pnpm-lock.yaml is out of date or unreachable; never install without the lockfile" \
    pnpm install --frozen-lockfile --prefer-offline
fi
if [ ! -f backend/Cargo.toml ]; then
  warn "backend workspace absent" "created in TODO P4"
elif [ "$check" = 1 ]; then
  ok "backend workspace present (crates are fetched by cargo fetch --locked)"
elif have cargo; then
  step "backend dependencies (cargo fetch --locked)" \
    "backend/Cargo.lock is out of date or a crate is unreachable" \
    cargo fetch --locked --manifest-path backend/Cargo.toml
fi

echo "Environment"
if [ "$check" = 1 ]; then
  if out=$(python3 infra/scripts/dev_env.py ensure --check 2>&1); then ok ".env: $out"; else warn ".env" "$out"; fi
else
  if out=$(python3 infra/scripts/dev_env.py ensure 2>&1); then ok ".env: $out"
  else err ".env" "fix .env.example (see the message below)"; show "$out"; fi
fi

echo "Services"
compose() { docker compose -f infra/dev/compose.yaml --env-file .env "$@"; }
if [ "$services" = 0 ]; then
  warn "dev services skipped" "--no-services (Postgres + Stalwart: infra/dev/compose.yaml)"
elif ! have docker || ! docker compose version >/dev/null 2>&1; then
  warn "docker: not installed" "install Docker + Compose for Postgres + Stalwart (infra/dev/compose.yaml); gates run without it"
elif [ ! -f .env ]; then
  warn "dev services" "no .env yet — run: bash infra/scripts/bootstrap.sh"
elif [ "$check" = 1 ]; then
  running=$(compose ps --services --status running 2>/dev/null || true)
  down=()
  for s in postgres stalwart; do grep -qx "$s" <<<"$running" || down+=("$s"); done
  if [ ${#down[@]} -eq 0 ]; then ok "dev services running: postgres, stalwart"
  else warn "dev services: ${down[*]} not running" "run: bash infra/scripts/bootstrap.sh"; fi
else
  step "dev services up: postgres, stalwart (infra/dev/compose.yaml)" \
    "see the compose output; a taken port is changed in .env (TOWHOM_*_PORT)" \
    compose up -d --wait --wait-timeout 180
fi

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
