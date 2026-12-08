#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# G-01/G-02 Apple run kit — macOS Electron on the Mac mini (needs macOS + Node >= 22; no Capacitor CLI).
# Builds once, discards one launch, then starts the hardened Electron shell N times in report mode. Each
# launch prints one RUN line: process spawn → page's G01_START (first list rows painted) on the host clock,
# plus the page's scroll and OPFS storage reports. Unpackaged dev Electron (P6 packages it).
# Feed the output to scripts/kit-summary.mjs.
#   bash scripts/run-macos.sh [runs=5] | tee macos.log
export G01_MIN_NODE=${G01_MIN_NODE:-22}
source "$(dirname "$0")/common.sh"
require_macos "run-macos.sh"
RUNS=${1:-5}
keep_awake
build_once
BUILD_ID=$(grep -rho -m1 -E '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' dist/assets | head -1)
ELECTRON=node_modules/.bin/electron
printf 'KIT {"surface":"macos","target":"electron","model":"%s","os":"macOS %s","electron":"%s","cpu":"%s","buildId":"%s","runs":%d}\n' \
  "$(sysctl -n hw.model)" "$(sw_vers -productVersion)" "$("$ELECTRON" --version)" "$(sysctl -n machdep.cpu.brand_string)" "$BUILD_ID" "$RUNS"

one_run() {
  local t0 out
  t0=$(now_ms)
  out=$(G01_REPORT=1 "$ELECTRON" . 2>/dev/null | grep -m1 '^G01_REPORT ')
  [ -n "$out" ] || { echo "SKIP kind=warm electron printed no G01_REPORT"; return; }
  T0=$t0 node -e '
    const r = JSON.parse(process.argv[1].slice("G01_REPORT ".length));
    if (!r.start) { console.log("SKIP kind=warm no start report"); process.exit(0); }
    console.log("RUN " + JSON.stringify({ kind: "warm", launchToListMs: r.start.wallClockMs - Number(process.env.T0),
      launchToPageMs: r.start.timeOriginMs - Number(process.env.T0),
      listReadyMs: r.start.listReadyMs, scroll: r.scroll, storage: r.storage }));' "$out"
}

one_run >/dev/null   # first launch (disk cache, code signing checks) is discarded
for _ in $(seq 1 "$RUNS"); do one_run; done
