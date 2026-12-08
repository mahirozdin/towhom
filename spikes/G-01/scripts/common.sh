#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Shared helpers for the G-01 launch and test scripts. Sourced, not executed.
SPIKE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$SPIKE" || exit 1

die() { echo "FAIL G-01 — $*" >&2; exit 1; }

# Node >= 24 by default (@capacitor/cli 9); scripts that never call the Capacitor CLI (run-macos.sh)
# set G01_MIN_NODE=22 (vite 8 and Electron need >= 22).
require_node() {
  local min=${G01_MIN_NODE:-24} major
  command -v node >/dev/null 2>&1 || die "node is not on PATH (Node >= $min required)"
  major=$(node -p 'process.versions.node.split(".")[0]')
  [ "$major" -ge "$min" ] || die "Node >= $min required, found $(node -v); put a Node $min+ bin directory first on PATH"
}

ensure_deps() {
  require_node
  if [ ! -d node_modules ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
    npm ci --no-audit --no-fund >/dev/null || die "npm ci failed"
  fi
}

# One build for every shell. Prints nothing; dist/ is the single artifact all shells load.
build_once() {
  ensure_deps
  npx vite build --logLevel warn || die "vite build failed"
}

# sha256 manifest of dist/ (relative path + hash), used to prove shells load the build unmodified.
dist_manifest() {  # $1 = directory
  (cd "$1" && find . -type f -print0 | sort -z | xargs -0 sha256sum)
}

find_chrome() {
  if [ -n "${CHROME_PATH:-}" ] && [ -x "$CHROME_PATH" ]; then echo "$CHROME_PATH"; return; fi
  local c
  for c in google-chrome chromium chromium-browser; do
    command -v "$c" >/dev/null 2>&1 && { command -v "$c"; return; }
  done
  c=$(ls -d "$HOME"/.cache/ms-playwright/chromium-*/chrome-linux64/chrome 2>/dev/null | sort -V | tail -1)
  [ -n "$c" ] && [ -x "$c" ] && { echo "$c"; return; }
  return 1
}

# Apple kit (P1.03) helpers.
require_macos() {
  [ "$(uname -s)" = Darwin ] || die "$1 runs on macOS (the owner's Mac mini, MV-01); see docs/benchmarks/g01-apple-run-kit.md"
}
now_ms() { perl -MTime::HiRes=time -e 'printf "%d\n", time * 1000'; }
# Keep the display awake while measuring (a sleeping display throttles animation frames).
keep_awake() { command -v caffeinate >/dev/null 2>&1 && { caffeinate -d -i -w $$ & } ; return 0; }
