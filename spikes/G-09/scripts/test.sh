#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# G-09 acceptance test (K1: npm run verify:task -- spikes/G-09/tests/...): signing-plan, preflight, checksum and
# CLI units on node:test, no dependencies, no network, no real signing material.
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$HERE"
command -v node >/dev/null || { echo "test.sh: node is not on PATH" >&2; exit 1; }
major=$(node -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 22 ] || { echo "test.sh: Node >= 22 required, found $(node -v)" >&2; exit 1; }
exec node --test --test-reporter=spec tests/*.test.mjs
