#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# G-01 acceptance test (K1: npm run verify:task -- spikes/G-01): builds the client ONCE, then proves
# the same, unmodified build renders in a headless browser and in the hardened Electron shell, and
# that Capacitor ships it byte-identical into the Android and iOS projects; P1.03 adds the Apple run kit
# checks (summary logic, OPFS probe in Electron, script guards); P1.04/P1.05 the G-02 store; P1.06 the G-03
# reader (policy units, Chromium/Firefox/WebKitGTK + Electron reader runs, cross-engine snapshot); P1.07 the G-04
# composer bake-off (TipTap vs Lexical units + license review, engine runs, CDP keystrokes/IME, Electron, bundle split). The emulator run itself is a
# development check (scripts/launch-android.sh), not part of this test (owner rule: no device gate).
source "$(dirname "$0")/common.sh"
build_once
CHROME=$(find_chrome) || die "no Chrome/Chromium found (set CHROME_PATH)"
export G01_CHROME="$CHROME"
if [ ! -d android ]; then
  npx cap add android >/dev/null || die "cap add android failed"
fi
npx cap copy android >/dev/null || die "cap copy android failed"
# P1.03: the iOS project is generated the same way (Linux can generate it; Xcode builds it on the Mac).
if [ ! -d ios ]; then
  npx cap add ios >/dev/null || die "cap add ios failed"
fi
npx cap copy ios >/dev/null || die "cap copy ios failed"
exec node scripts/test.mjs
