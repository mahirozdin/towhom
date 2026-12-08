#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# G-01 P1.02 Android measurement: installs the spike APK on the attached emulator/device, then runs
# N cold and N warm starts. Start-up = logcat time of ActivityTaskManager's "START u0 … g01" line to the
# page's G01_START line (first list rows painted), both on the device clock. Each run also yields the
# page's G01_SCROLL frame report; one extra run captures `dumpsys gfxinfo` around the scroll.
#   Standalone (needs only adb + the APK), so it can run on the machine the emulator is attached to:
#   bash measure-android.sh <app-debug.apk> [runs=5]     Env: ADB (default: adb on PATH), ANDROID_SERIAL.
#   Warm start = process alive, activity destroyed and recreated (am start --activity-clear-task),
#   so the WebView reloads the page; Android reports LaunchState WARM.
set -euo pipefail
APK=${1:?usage: measure-android.sh <apk> [runs]}
RUNS=${2:-5}
ADB=${ADB:-adb}
PKG=app.towhom.spike.g01
ACT=$PKG/.MainActivity

log_ms() {  # $1 = pattern; prints the epoch-ms of the first matching logcat line
  "$ADB" logcat -d -v epoch | grep -m1 -E "$1" | awk '{ split($1, a, "."); printf "%d\n", a[1] * 1000 + substr(a[2] "000", 1, 3) }'
}
wait_for() {  # $1 = pattern, $2 = timeout s
  local i
  for i in $(seq 1 $(( $2 * 4 ))); do
    "$ADB" logcat -d | grep -q -E "$1" && return 0
    sleep 0.25
  done
  echo "timeout waiting for $1" >&2; return 1
}
one_run() {  # $1 = cold|warm
  "$ADB" logcat -c
  local am
  if [ "$1" = cold ]; then
    "$ADB" shell am force-stop "$PKG"; sleep 1
    am=$("$ADB" shell am start -W -n "$ACT")
  else
    am=$("$ADB" shell am start -W --activity-clear-task -n "$ACT")
  fi
  wait_for 'G01_SCROLL ' 60
  local t_start t_ready state total scroll
  t_start=$(log_ms "START u0 .*$PKG")
  t_ready=$(log_ms 'G01_START ')
  state=$(echo "$am" | awk '/LaunchState/ { print $2 }' | tr -d '\r')
  total=$(echo "$am" | awk '/TotalTime/ { print $2 }' | tr -d '\r')
  scroll=$("$ADB" logcat -d | grep -o -m1 'G01_SCROLL .*' | cut -d' ' -f2- | tr -d '\r')
  echo "RUN kind=$1 launchState=$state amTotalTimeMs=$total listReadyMs=$(( t_ready - t_start )) scroll=$scroll"
}

"$ADB" install -r "$APK" >/dev/null
echo "DEVICE $("$ADB" shell getprop ro.product.model | tr -d '\r') sdk=$("$ADB" shell getprop ro.build.version.sdk | tr -d '\r') abi=$("$ADB" shell getprop ro.product.cpu.abi | tr -d '\r')"
echo "WEBVIEW $("$ADB" shell dumpsys webviewupdate | grep -m1 'Current WebView package' | tr -d '\r')"
echo "REFRESH $("$ADB" shell dumpsys display | grep -m1 -o 'fps=[0-9.]*' | tr -d '\r')"
one_run cold >/dev/null  # first install run (dex/compile caches) is discarded
for _ in $(seq 1 "$RUNS"); do one_run cold; done
for _ in $(seq 1 "$RUNS"); do one_run warm; done
# gfxinfo for one scroll: reset once the list is ready, dump after the benchmark.
"$ADB" logcat -c
"$ADB" shell am start -W --activity-clear-task -n "$ACT" >/dev/null
wait_for 'G01_START ' 30
"$ADB" shell dumpsys gfxinfo "$PKG" reset >/dev/null
wait_for 'G01_SCROLL ' 60
"$ADB" shell dumpsys gfxinfo "$PKG" | grep -E 'Total frames rendered|Janky frames|50th percentile|90th percentile|95th percentile|99th percentile' | sed 's/^/GFXINFO /' | tr -d '\r'
