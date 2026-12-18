#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# infra/smoke/mobile.sh — `npm run verify:smoke -- mobile` (P12.14, ADR-0023). Sourced by infra/scripts/smoke.sh
# (ROOT, SMOKE_TMP, the server helpers). Optional and never a merge gate (ADR-0018): it needs a booted emulator or a
# phone with USB debugging, which neither CI nor K2 has.
#
#   1. device preflight (apps/shell-capacitor/scripts/smoke-android.cjs preflight): exactly one ready device, or the
#      ANDROID_SERIAL one; otherwise FAIL with the reason (no adb, no device, unauthorized, offline, several devices)
#   2. Playwright (playwright.mobile.config.ts → e2e/journeys-android.spec.ts) builds the journey test build (the
#      shipped index.html + the mail harness, backend http://127.0.0.1:<port>), the debug-only WebView-debuggable
#      Capacitor variant (app.towhom.client.smoke, cleartext to loopback only) and installs it; the fake backend runs
#      on the host and reaches the device over `adb reverse`; the P12.09 journeys run in the app's WebView (sign-in with
#      the towhom://auth/callback deep link delivered as an Android intent, connect, sign-out; read → compose → send;
#      the Android column of the capability matrix); the app and the reverse port are removed afterwards.
# Contract: docs/development/verification.md ("Run test").

mobile_fail() {
  echo "FAIL smoke mobile — $1"
  [ -n "${2:-}" ] && [ -f "$2" ] && { echo "── log (last 60 lines) ──"; tail -n 60 "$2"; }
  exit 1
}

# 1. device: FAIL with the reason before anything is built
SMOKE_ANDROID_SERIAL=$(node "$ROOT/apps/shell-capacitor/scripts/smoke-android.cjs" preflight 2>"$SMOKE_TMP/preflight.err") || {
  cat "$SMOKE_TMP/preflight.err"
  exit 1
}
echo "smoke mobile: device $SMOKE_ANDROID_SERIAL"

eval "$(python3 "$ROOT/infra/scripts/toolchain.py" env 2>/dev/null)" || true
CLIENT="$ROOT/apps/client"
if [ ! -x "$CLIENT/node_modules/.bin/playwright" ] || [ ! -x "$ROOT/apps/shell-capacitor/node_modules/.bin/cap" ]; then
  echo "smoke mobile: installing dependencies"
  (cd "$ROOT" && pnpm install --frozen-lockfile --prefer-offline) >"$SMOKE_TMP/pnpm-install.log" 2>&1 ||
    mobile_fail "pnpm install --frozen-lockfile failed" "$SMOKE_TMP/pnpm-install.log"
fi

# 2. build, install and run the journeys in the app's WebView
(cd "$CLIENT" && SMOKE_ANDROID_SERIAL="$SMOKE_ANDROID_SERIAL" SMOKE_OUTPUT_DIR="$SMOKE_TMP/pw-android" \
  node_modules/.bin/playwright test -c playwright.mobile.config.ts) >"$SMOKE_TMP/playwright-android.log" 2>&1 ||
  mobile_fail "Playwright: the Android journeys failed" "$SMOKE_TMP/playwright-android.log"
echo "smoke mobile: PASS E01 journeys on Android — sign-in (deep link), connect, sign-out in the shipped app, read, compose, send, capability matrix (device $SMOKE_ANDROID_SERIAL)"
