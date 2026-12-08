#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Shared helpers for the G-01 launch and test scripts. Sourced, not executed.
SPIKE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$SPIKE" || exit 1

die() { echo "FAIL G-01 — $*" >&2; exit 1; }

require_node() {
  command -v node >/dev/null 2>&1 || die "node is not on PATH (Node >= 24 required by @capacitor/cli 9)"
  local major
  major=$(node -p 'process.versions.node.split(".")[0]')
  [ "$major" -ge 24 ] || die "Node >= 24 required, found $(node -v); put a Node 24 bin directory first on PATH"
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
