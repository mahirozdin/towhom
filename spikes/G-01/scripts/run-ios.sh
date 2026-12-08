#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# G-01/G-02 Apple run kit, step 2 — iOS (WKWebView) on the Mac mini. Needs macOS + Xcode + Node >= 22 (npm ci
# only: the generated project links the Capacitor Swift package from node_modules/@capacitor/ios; the
# Capacitor CLI itself is not run here). Builds the generated ios/ project (prepare-ios.sh), installs it,
# discards one launch, then measures
# N warm launches (process terminated, app relaunched) and, with G01_COLD=1, N cold launches (simulator
# rebooted before each). Every launch prints one RUN line: launch command → page's G01_START (first list
# rows painted) on the host clock, split at the page's navigation start (launchToPageMs = native shell +
# WKWebView spin-up), plus the page's G01_SCROLL and G01_STORAGE (OPFS) reports. Every launch, the discarded
# first one (fresh install) included, also prints the page's G02_STORE line (P1.04/P1.05 local store); a launch
# is stopped only once that line arrived (up to 300 s).
# Feed the output to scripts/kit-summary.mjs.
#   bash scripts/run-ios.sh [runs=5] | tee ios.log
#   Env: G01_SIM       simulator name or UDID (default: the booted one, else the first available iPhone)
#        G01_DEVICE    physical iPhone UDID instead of a simulator (needs G01_TEAM; MV-01 device run)
#        G01_TEAM      Apple development team ID for signing a device build
#        G01_APP_ID    bundle id override for signing (default app.towhom.spike.g01)
#        G01_COLD=1    also run cold launches (simulator only)
export G01_MIN_NODE=${G01_MIN_NODE:-22}
source "$(dirname "$0")/common.sh"
require_macos "run-ios.sh"
RUNS=${1:-5}
APP_ID=${G01_APP_ID:-app.towhom.spike.g01}
[ -d ios/App/App.xcodeproj ] || die "no ios/ project: run scripts/prepare-ios.sh first (any host with Node >= 24)"
command -v xcodebuild >/dev/null || die "xcodebuild not found (install Xcode)"
ensure_deps
mkdir -p .run
keep_awake
DD=.run/ios-dd
LOG=.run/ios-launch.log

if [ -n "${G01_DEVICE:-}" ]; then
  TARGET=device UDID=$G01_DEVICE
  [ -n "${G01_TEAM:-}" ] || die "G01_TEAM (development team ID) is required to sign a device build"
  SIGN=(-allowProvisioningUpdates "DEVELOPMENT_TEAM=$G01_TEAM" "PRODUCT_BUNDLE_IDENTIFIER=$APP_ID")
  PRODUCTS=Debug-iphoneos
  MODEL=$(xcrun devicectl device info details --device "$UDID" 2>/dev/null | awk -F': ' '/marketingName|productType/ {print $2; exit}')
  OSV=$(xcrun devicectl device info details --device "$UDID" 2>/dev/null | awk -F': ' '/osVersionNumber/ {print $2; exit}')
else
  TARGET=simulator
  if [[ "${G01_SIM:-}" =~ ^[0-9A-F-]{36}$ ]]; then UDID=$G01_SIM
  elif [ -z "${G01_SIM:-}" ]; then UDID=$(xcrun simctl list devices booted | grep -Eo '[0-9A-F-]{36}' | head -1)
  fi
  if [ -z "${UDID:-}" ]; then
    name=${G01_SIM:-iPhone}
    UDID=$(xcrun simctl list devices available | grep -F "    $name" | grep -Eo '[0-9A-F-]{36}' | head -1)
    [ -n "$UDID" ] || die "no available simulator matching '$name' (xcrun simctl list devices available)"
  fi
  xcrun simctl boot "$UDID" 2>/dev/null || true
  xcrun simctl bootstatus "$UDID" -b >/dev/null || die "simulator $UDID did not boot"
  SIGN=("PRODUCT_BUNDLE_IDENTIFIER=$APP_ID")
  PRODUCTS=Debug-iphonesimulator
  MODEL=$(xcrun simctl list devices | grep -F "$UDID" | sed -E 's/^ *(.*) \([0-9A-F-]{36}\).*/\1/' | head -1)
  OSV=$(xcrun simctl list devices | awk -v u="$UDID" '/^-- /{os=$0} index($0,u){print os; exit}' | sed -E 's/-- (.*) --/\1/')
fi

xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Debug -destination "id=$UDID" \
  -derivedDataPath "$DD" "${SIGN[@]}" -quiet build || die "xcodebuild failed"
APP="$DD/Build/Products/$PRODUCTS/App.app"
[ -d "$APP" ] || die "built app not found at $APP"
BUILD_ID=$(grep -rho -m1 -E '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' "$APP/public/assets" | head -1)

if [ "$TARGET" = device ]; then
  xcrun devicectl device install app --device "$UDID" "$APP" >/dev/null || die "devicectl install failed"
else
  xcrun simctl install "$UDID" "$APP" || die "simctl install failed"
fi
printf 'KIT {"surface":"ios","target":"%s","model":"%s","os":"%s","xcode":"%s","host":"%s","buildId":"%s","runs":%d}\n' \
  "$TARGET" "$MODEL" "$OSV" "$(xcodebuild -version | head -1)" "$(sysctl -n hw.model)" "$BUILD_ID" "$RUNS"

field() { grep -o -m1 "$1 {.*}" "$LOG" | sed "s/^$1 //" | tr -d '\r'; }
one_run() {  # $1 = cold|warm; prints one G02_STORE line, then one RUN line or a SKIP line
  if [ "$TARGET" = simulator ]; then
    xcrun simctl terminate "$UDID" "$APP_ID" >/dev/null 2>&1 || true
    if [ "$1" = cold ]; then
      xcrun simctl shutdown "$UDID" >/dev/null 2>&1; xcrun simctl boot "$UDID"; xcrun simctl bootstatus "$UDID" -b >/dev/null
      sleep 5
    fi
  fi
  sleep 1
  : > "$LOG"
  local t0 pid
  t0=$(now_ms)
  if [ "$TARGET" = device ]; then
    xcrun devicectl device process launch --console --terminate-existing --device "$UDID" "$APP_ID" > "$LOG" 2>&1 &
  else
    xcrun simctl launch --console-pty --terminate-running-process "$UDID" "$APP_ID" > "$LOG" 2>&1 &
  fi
  pid=$!
  kit_wait_log "$LOG" "$pid" 300
  kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
  kit_store_line "$LOG"
  local start scroll storage wall ready origin
  start=$(field G01_START); scroll=$(field G01_SCROLL); storage=$(field G01_STORAGE)
  wall=$(sed -nE 's/.*"wallClockMs":([0-9]+).*/\1/p' <<<"$start")
  ready=$(sed -nE 's/.*"listReadyMs":([0-9]+).*/\1/p' <<<"$start")
  origin=$(sed -nE 's/.*"timeOriginMs":([0-9]+).*/\1/p' <<<"$start")
  if [ -z "$wall" ]; then echo "SKIP kind=$1 no G01_START within 300 s (see $LOG)"; return; fi
  local page=null
  [ -n "$origin" ] && page=$(( origin - t0 ))
  printf 'RUN {"kind":"%s","launchToListMs":%d,"launchToPageMs":%s,"listReadyMs":%s,"scroll":%s,"storage":%s}\n' \
    "$1" "$(( wall - t0 ))" "$page" "${ready:-null}" "${scroll:-null}" "${storage:-null}"
}

# First launch after install (caches, WebKit process spin-up): its timing is discarded, its G02_STORE (fresh
# install: key created, store seeded) is kept.
one_run warm | grep '^G02_STORE '
for _ in $(seq 1 "$RUNS"); do one_run warm; done
if [ "${G01_COLD:-}" = 1 ] && [ "$TARGET" = simulator ]; then
  for _ in $(seq 1 "$RUNS"); do one_run cold; done
fi
