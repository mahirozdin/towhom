#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Capacitor Android shell: build once, generate the Android project (never committed), copy the
# unmodified dist/ into it, assemble a debug APK and — if an emulator/device is attached — install it,
# start it and print the page's G01_REPORT line from logcat.
#   Env: JAVA_HOME (default ~/Android/jdk), ANDROID_HOME (default ~/Android/Sdk),
#        ANDROID_SERIAL (pick a device), G01_NO_START=1 (install only; start it yourself).
# Gradle: the generated wrapper is pointed at the machine's single Gradle (9.8.2 -bin).
source "$(dirname "$0")/common.sh"
APP_ID=app.towhom.spike.g01
GRADLE_DIST='https\://services.gradle.org/distributions/gradle-9.8.2-bin.zip'

: "${JAVA_HOME:=$HOME/Android/jdk}"
: "${ANDROID_HOME:=$HOME/Android/Sdk}"
export JAVA_HOME ANDROID_HOME
[ -x "$JAVA_HOME/bin/java" ] || die "no JDK at JAVA_HOME=$JAVA_HOME"
[ -d "$ANDROID_HOME/platforms" ] || die "no Android SDK at ANDROID_HOME=$ANDROID_HOME"
ADB="$ANDROID_HOME/platform-tools/adb"

build_once
[ -d android ] || npx cap add android >/dev/null || die "cap add android failed"
sed -i "s#^distributionUrl=.*#distributionUrl=$GRADLE_DIST#" android/gradle/wrapper/gradle-wrapper.properties
echo "sdk.dir=$ANDROID_HOME" > android/local.properties
npx cap sync android >/dev/null || die "cap sync android failed"
(cd android && ./gradlew --quiet assembleDebug) || die "gradle assembleDebug failed"
APK=android/app/build/outputs/apk/debug/app-debug.apk
echo "APK $APK ($(du -h "$APK" | cut -f1))"

if ! "$ADB" get-state >/dev/null 2>&1; then
  echo "No device attached: APK built, not installed."
  exit 0
fi
"$ADB" install -r "$APK" >/dev/null || die "adb install failed"
"$ADB" logcat -c
if [ "${G01_NO_START:-}" = "1" ]; then
  echo "Installed $APP_ID; start it, then: $ADB logcat -d | grep G01_REPORT"
  exit 0
fi
"$ADB" shell am start -W -n "$APP_ID/.MainActivity" | grep -E 'Status|TotalTime|WaitTime'
for _ in $(seq 1 60); do
  line=$("$ADB" logcat -d | grep -o 'G01_REPORT .*' | head -1)
  [ -n "$line" ] && { echo "$line"; exit 0; }
  sleep 0.5
done
die "no G01_REPORT in logcat within 30 s"
