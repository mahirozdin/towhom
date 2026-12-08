#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# G-01 acceptance test (K1: npm run verify:task -- spikes/G-01): builds the client ONCE, then proves
# the same, unmodified build renders in a headless browser and in the hardened Electron shell, and
# that Capacitor ships it byte-identical into the Android project. The emulator run itself is a
# development check (scripts/launch-android.sh), not part of this test (owner rule: no device gate).
source "$(dirname "$0")/common.sh"
build_once
CHROME=$(find_chrome) || die "no Chrome/Chromium found (set CHROME_PATH)"
export G01_CHROME="$CHROME"
if [ ! -d android ]; then
  npx cap add android >/dev/null || die "cap add android failed"
fi
npx cap copy android >/dev/null || die "cap copy android failed"
exec node scripts/test.mjs
