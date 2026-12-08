#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# G-08 acceptance test (K1: npm run verify:task -- spikes/G-08): flow and string units (node:test, no
# dependencies), then a headless Chromium click-through of the real page over CDP: the happy path in English,
# the Advanced Protection and Workspace admin-block branches, the Turkish page, and zero non-loopback requests.
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$HERE"
command -v node >/dev/null || { echo "test.sh: node is not on PATH" >&2; exit 1; }
major=$(node -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 22 ] || { echo "test.sh: Node >= 22 required (global WebSocket for CDP), found $(node -v)" >&2; exit 1; }
exec node --test --test-reporter=spec tests/*.test.mjs
