#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# G-02 (P1.04) Android WebView measurement: the same three launches as scripts/g02-engines.mjs, on the
# attached emulator/device, reading the page's G02_STORE line from logcat (the page runs the store after
# the scroll benchmark and the OPFS probe):
#   fresh — `pm clear` (empty app data), start: seeds 100k rows into SQLite WASM + FTS5 on OPFS;
#   reuse — force-stop, start again: rows must still be there, launch counter 1;
#   wipe  — `pm clear` again (app data cleared = eviction), start: the store must rebuild from scratch.
# Prints one "G02_RUN {engine, step, cleared, report}" line per launch; summarise with
#   node scripts/g02-engines.mjs --summarize <log>
# Standalone (needs only adb + the APK), like measure-android.sh.
#   bash measure-android-g02.sh <app-debug.apk>     Env: ADB (default: adb on PATH), ANDROID_SERIAL.
set -euo pipefail
APK=${1:?usage: measure-android-g02.sh <apk>}
ADB=${ADB:-adb}
PKG=app.towhom.spike.g01
ACT=$PKG/.MainActivity

wait_store() {  # prints the G02_STORE JSON or "null" after 300 s
  local i line
  for i in $(seq 1 1200); do
    line=$("$ADB" logcat -d | grep -o -m1 'G02_STORE .*' || true)
    [ -n "$line" ] && { echo "${line#G02_STORE }" | tr -d '\r'; return 0; }
    sleep 0.25
  done
  echo null
}
one_run() {  # $1 = step, $2 = clear (1/0)
  "$ADB" shell am force-stop "$PKG"
  [ "$2" = 1 ] && "$ADB" shell pm clear "$PKG" >/dev/null
  sleep 1
  "$ADB" logcat -c
  "$ADB" shell am start -W -n "$ACT" >/dev/null
  local store
  store=$(wait_store)
  printf 'G02_RUN {"engine":"android-webview","step":"%s","cleared":%s,"report":{"store":%s}}\n' \
    "$1" "$([ "$2" = 1 ] && echo true || echo false)" "$store"
}

"$ADB" install -r "$APK" >/dev/null
echo "DEVICE $("$ADB" shell getprop ro.product.model | tr -d '\r') sdk=$("$ADB" shell getprop ro.build.version.sdk | tr -d '\r') abi=$("$ADB" shell getprop ro.product.cpu.abi | tr -d '\r')"
echo "WEBVIEW $("$ADB" shell dumpsys webviewupdate | grep -m1 'Current WebView package' | tr -d '\r')"
one_run fresh 1
one_run reuse 0
one_run wipe 1
"$ADB" shell am force-stop "$PKG"
