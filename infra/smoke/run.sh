#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# infra/smoke/run.sh — the verify:smoke flow (P4.05). Sourced by infra/scripts/smoke.sh, which provides
# ROOT, SMOKE_TMP, start_server, stop_server, server_logs and stops every server on exit.
#
#   1. client dependencies, browsers and the Electron runtime; build towhom-api, start it with the fake-provider stub on a free loopback port
#   2. start the web client (Vite) on a free port, proxying /api to that backend
#   3. Playwright (headless Chromium) runs every e2e spec: the start page → data-backend="ok", the CSP boundary,
#      and the offline round trip E04 on the web and in the Electron shell (e2e/offline.spec.ts, P6.10; its fake
#      provider answers /v1/* through request routing and it builds its own Electron test build)
#   4. the reader corpus gate (P11.05): golden-corpus visual regression and sandbox-escape probes of tests/html-corpus/
#      in Chromium, Firefox, WebKit and the Electron shell (playwright.corpus.config.ts)
#   4b. UX e2e on four surfaces (P11.06–P11.09): the optimistic mail actions (≤ 50 ms feedback, undo, batch partial
#      success, mark-read preference), mail search (Turkish/CJK, local first, coverage, server completion, filters),
#      the attachment explorer and contacts (sandboxed preview, sniff check, executables never opened, correspondent
#      history) and the connection / sync health with the offline scope (offline, server outage, retry, provider
#      outage, pending changes, scope narrowing purges this device only) and (P11.18) the UX-01/02/03 inbox, provider-folder /
#      pane-layout and reader scenarios in Chromium, Firefox, WebKit and the Electron shell; P12.09 adds the E01 journeys — sign-in, connect a mailbox and sign-out in the shipped app, read → compose → send
#      on the mail harness — and each surface's capabilities against docs/product/capability-matrix.md
#      (playwright.surfaces.config.ts)
#   4c. client performance benches (P11.10): 100k-message list, open (cached text and realistic HTML), simple and complex
#      search and scroll-frame times on a production build of the bench harness (each spec builds and serves its
#      own; the Vite server above is not used) in Chromium, Firefox, WebKit and the Electron shell, gated against
#      apps/client/e2e/perf-baseline.json (median over baseline × load factor × 2 + 5 ms fails); p95 vs the [TARGET] budget is recorded
#      in perf-<surface>.json and enforced only with PERF_ENFORCE_BUDGET=1 (playwright.perf.config.ts)
#   4d. start-up and desktop memory benches (P17.12): web cold first load to interactive (the shipped index.html, fresh
#      profile, broadband profile) and warm start to the cached inbox (app-shell worker, persisted store) in Chromium,
#      Firefox and WebKit; warm start (relaunch) and process-tree memory, idle and with a thread + composer, in the
#      Electron shell; gated against apps/client/e2e/startup-baseline.json, records startup-<surface>.json
#      (playwright.startup.config.ts)
#   5. stop the backend → the start-page spec must FAIL, and passes only when told to expect "down"
#   6. fresh self-host e2e (P16.04, infra/compose/e2e/run.sh): the production compose from scratch with a test identity
#      provider and a provisioned Stalwart; the official web client and the Electron shell sign in (bootstrap code,
#      towhom:// deep link, app://towhom CORS origin), connect Stalwart, read and send. Needs Docker; builds the images
#      unless SELFHOST_SKIP_BUILD=1
# Order (P17.26): SMOKE_SCOPE (smoke.sh; `--since` narrows it) names the scenarios — app (3, 5), corpus (4), surfaces (4b),
# bench (4c, 4d), selfhost (6). 3, 4, 4b (two lanes) and 6 run side by side, and every bench surface builds and seeds
# beside them. Times are measured only once 3, 4, 4b, the image builds of 6 and all seeding are over: first the scenarios
# of 4b tagged @timing (≤ 50 ms action feedback; the lanes leave them out), one surface after the other, then the
# benches, one surface at a time (e2e/bench-turn.ts).
# Every step is bounded; every red lane prints its log and the run exits 1. Contract:
# docs/development/verification.md ("Run test").

smoke_fail() {
  echo "FAIL smoke — $1"
  [ -n "${2:-}" ] && [ -f "$2" ] && { echo "── log (last 40 lines) ──"; tail -n 40 "$2"; }
  server_logs towhom-smoke-api
  server_logs towhom-smoke-web
  exit 1
}

# wait_http URL SECONDS [EXPECT_SUBSTRING] — poll until URL answers 2xx (and contains the substring).
wait_http() {
  python3 - "$@" <<'PY'
import sys, time, urllib.request
url, limit = sys.argv[1], float(sys.argv[2])
text = sys.argv[3] if len(sys.argv) > 3 else ''
end = time.monotonic() + limit
while time.monotonic() < end:
    try:
        with urllib.request.urlopen(url, timeout=2) as r:
            if text in r.read().decode('utf-8', 'replace'):
                sys.exit(0)
    except Exception:
        pass
    time.sleep(0.25)
sys.exit(1)
PY
}

free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'; }

eval "$(python3 "$ROOT/infra/scripts/toolchain.py" env 2>/dev/null)" || true
CLIENT="$ROOT/apps/client"

want() { [[ " $SMOKE_SCOPE " == *" $1 "* ]]; }
for scenario in app corpus surfaces bench selfhost; do
  want "$scenario" || echo "SKIP smoke $scenario — untouched since ${SINCE:0:12}"
done

# 1. client dependencies (fresh checkout: frozen lockfile, as verify:batch) and browsers. Firefox and WebKit are the builds
# pinned by @playwright/test (shared ~/.cache/ms-playwright; installed once here when missing); WebKit's missing host
# libraries come from infra/scripts/webkit_host.sh (no root).
if [ ! -x "$CLIENT/node_modules/.bin/playwright" ] || [ ! -x "$CLIENT/node_modules/.bin/vite" ]; then
  echo "smoke: installing client dependencies"
  (cd "$ROOT" && pnpm install --frozen-lockfile --prefer-offline) >"$SMOKE_TMP/pnpm-install.log" 2>&1 ||
    smoke_fail "pnpm install --frozen-lockfile failed" "$SMOKE_TMP/pnpm-install.log"
fi
if want corpus || want surfaces || want bench; then
  (cd "$CLIENT" && node_modules/.bin/playwright install firefox webkit) >"$SMOKE_TMP/playwright-install.log" 2>&1 ||
    smoke_fail "playwright install firefox webkit failed" "$SMOKE_TMP/playwright-install.log"
fi
# The Electron runtime of a fresh checkout is unpacked on first use. Several lanes start the shell side by side: each would
# unpack it into the same directory and one would start a binary another still writes (`spawn ETXTBSY`), so it is done once here.
# A ready distribution in ELECTRON_OVERRIDE_DIST_PATH is what the lanes start (e2e/electron-support.ts), and install-electron
# would download without looking at it: nothing is installed then, so the smoke also starts offline.
electron_override_ready() {  # ask the electron package itself: it folds `..` in the path as text, the shell does not (P17.36)
  [ -n "${ELECTRON_OVERRIDE_DIST_PATH:-}" ] || return 1
  (cd "$CLIENT" && node -e 'const fs = require("fs"); fs.accessSync(require(process.argv[1]), fs.constants.X_OK)' \
    "$ROOT/apps/shell-electron/node_modules/electron") >/dev/null 2>&1
}
if ! electron_override_ready; then
  (cd "$ROOT/apps/shell-electron" && node_modules/.bin/install-electron) >"$SMOKE_TMP/electron-install.log" 2>&1 ||
    smoke_fail "install-electron failed" "$SMOKE_TMP/electron-install.log"
fi

RED=()
# finish_lane NAME WHAT PASS-TEXT — wait for a lane and report it; a red one is remembered, the others still finish
finish_lane() {
  if wait_lane "$1"; then
    echo "smoke: PASS $3 (${SECONDS}s)"
  else
    echo "FAIL smoke $1 — $2"
    # Playwright prints a failure where it happens and goes on: show those blocks, the end of the log may be far away.
    # A failure starts with "  1) [project] › file:line:col › title"; a config without projects (self-host) has no "[project] › ".
    # A block ends at the next failure, progress line or summary; the limit is per failure, so none hides a later one (P17.30)
    # Colour and cursor codes (FORCE_COLOR) stand before those marks, so they are removed first (P17.34)
    awk -v max=80 '
      function finish() { if (n > max) printf "    … (%d more lines of this failure)\n", n - max; n = blank = 0 }
      { gsub(/\033\[[0-9;?]*[A-Za-z]/, "") }
      /^ +[0-9]+\) .*:[0-9]+:[0-9]+ › / { finish(); block = 1 }
      /^\[/ || /^  [0-9]+ [a-z]/ { finish(); block = 0 }
      !block { next }
      /^ *$/ { blank++; next }
      { for (; blank > 0; blank--) if (++n <= max) print ""; if (++n <= max) print }
      END { finish() }' "$(lane_log "$1")" || true
    echo "── log (last 40 lines) ──"
    tail -n 40 "$(lane_log "$1")"
    RED+=("$1")
  fi
}
# playwright_run NAME CONFIG [ARG…] — one Playwright run with its own output directory (Playwright clears it at the start)
playwright_run() {
  local name=$1 config=$2
  shift 2
  cd "$CLIENT" && SMOKE_WEB_URL="${WEB_URL:-}" SMOKE_EXPECT_BACKEND="${EXPECT_BACKEND:-ok}" SMOKE_OUTPUT_DIR="$SMOKE_TMP/pw-$name" \
    node_modules/.bin/playwright test -c "$config" "$@"
}

# 6. fresh self-host e2e against the production compose (its own stack, images and teardown): first, because its image
# builds take longest
SELFHOST_BUILT="$SMOKE_TMP/selfhost-built"
selfhost_lane() {  # the mark is set even when the build fails, so nothing waits for it in vain
  local rc=0
  # a live run of the same stack (another worktree's smoke, or one that was just stopped) ends within minutes: about 10 each
  SELFHOST_LOCK_WAIT=1200 SELFHOST_BUILT_MARK="$SELFHOST_BUILT" bash "$ROOT/infra/compose/e2e/run.sh" || rc=$?
  touch "$SELFHOST_BUILT"
  return "$rc"
}
if want selfhost; then start_lane selfhost selfhost_lane; fi
wait_images() { if want selfhost; then until [ -e "$SELFHOST_BUILT" ]; do sleep 1; done; fi; }

# 4c, 4d. the benches: one process per surface, all seeding at once, measured one after the other (e2e/bench-turn.ts)
BENCHES=()
if want bench; then
  for kind in perf startup; do
    for surface in chromium firefox webkit electron; do BENCHES+=("$kind-$surface"); done
  done
  BENCH_TURNS="$SMOKE_TMP/bench-turns"
  mkdir -p "$BENCH_TURNS"
  printf '%s\n' "${BENCHES[@]}" >"$BENCH_TURNS/order"
  # one functional lane may run longer than the time limit of a bench turn: its log shows that the run still moves
  for lane in app corpus surfaces-1 surfaces-2 selfhost; do
    if want "${lane%-[12]}"; then ln -s "$(lane_log "$lane")" "$BENCH_TURNS/progress-$lane"; fi
  done
  bench_lane() {  # KIND-SURFACE; `done-<id>` whatever happened, so a crashed bench never holds the next one back
    local rc=0
    (BENCH_TURN_DIR="$BENCH_TURNS" BENCH_TURN_ID=$1 playwright_run "$1" "playwright.${1%%-*}.config.ts" --project="${1#*-}") || rc=$?
    touch "$BENCH_TURNS/done-$1"
    return "$rc"
  }
  for b in "${BENCHES[@]}"; do start_lane "$b" bench_lane "$b"; done
fi

if want app || want corpus || want surfaces; then
# 2. backend and web client
echo "smoke: building towhom-api"
cargo build --manifest-path "$ROOT/backend/Cargo.toml" -p api --bin towhom-api >"$SMOKE_TMP/cargo-build.log" 2>&1 ||
  smoke_fail "cargo build -p api failed" "$SMOKE_TMP/cargo-build.log"
TARGET_DIR=$(cargo metadata --manifest-path "$ROOT/backend/Cargo.toml" --format-version 1 --no-deps 2>/dev/null |
  python3 -c 'import json,sys; print(json.load(sys.stdin)["target_directory"])') ||
  smoke_fail "cannot read the cargo target directory"
API_BIN="$TARGET_DIR/debug/towhom-api"
[ -x "$API_BIN" ] || smoke_fail "$API_BIN was not built"

API_PORT=$(free_port) WEB_PORT=$(free_port)
API_URL="http://127.0.0.1:$API_PORT" WEB_URL="http://127.0.0.1:$WEB_PORT"

# The smoke backend is the database-free stub: a database configuration exported by the caller's shell would select
# the PostgreSQL composition root instead (P5.16), so it is removed from the process environment.
start_server towhom-smoke-api -- env -u DATABASE_URL -u DATABASE_URL_FILE \
  "$API_BIN" --fake-provider --listen "127.0.0.1:$API_PORT" ||
  smoke_fail "could not start towhom-api"
wait_http "$API_URL/health" 30 '"status":"ok"' || smoke_fail "towhom-api did not answer $API_URL/health within 30 s"
echo "smoke: backend healthy at $API_URL (fake-provider stub)"

# --bypass-lock: Vite refuses a second dev server of one checkout, and a developer's may be running; this one has its own
# port, backend and dependency cache (vite.config.ts). In the shared cache it would discard the files the developer's server
# still serves: the option changes Vite's config hash (P22.11).
start_server towhom-smoke-web -- env "PATH=$PATH" "TOWHOM_API_URL=$API_URL" "TOWHOM_VITE_CACHE_DIR=$SMOKE_TMP/vite-cache" \
  "$CLIENT/node_modules/.bin/vite" "$CLIENT" --host 127.0.0.1 --port "$WEB_PORT" --strictPort --bypass-lock ||
  smoke_fail "could not start the web client"
wait_http "$WEB_URL/" 60 'id="root"' || smoke_fail "the web client did not serve $WEB_URL/ within 60 s"
wait_http "$WEB_URL/api/health" 15 '"status":"ok"' || smoke_fail "the web client does not proxy /api to the backend"
echo "smoke: web client at $WEB_URL"

# 3, 4, 4b. the functional e2e, side by side; the surfaces in two lanes
if want app; then start_lane app playwright_run app playwright.config.ts; fi
if want corpus; then start_lane corpus playwright_run corpus playwright.corpus.config.ts; fi
if want surfaces; then
  start_lane surfaces-1 playwright_run surfaces-1 playwright.surfaces.config.ts --grep-invert @timing --project=chromium --project=electron
  start_lane surfaces-2 playwright_run surfaces-2 playwright.surfaces.config.ts --grep-invert @timing --project=firefox --project=webkit
fi
if want corpus; then
  finish_lane corpus "the reader corpus gate failed" "reader corpus gate — golden corpus as expected + visual regression, escape probes inert, controls fire (Chromium, Firefox, WebKit, Electron)"
fi
UX="optimistic mail actions — undo, batch partial success, mark-read preference; search — Turkish/CJK, local first, coverage, server completion, filters; attachments and contacts — sandboxed preview, sniff check, executables never opened, correspondent history; inbox, workspace, reader; E01 journeys — sign-in, connect, sign-out in the shipped app, read, compose, send, capability matrix"
if want surfaces; then
  finish_lane surfaces-1 "the UX e2e failed (Chromium, Electron)" "$UX (Chromium, Electron)"
  finish_lane surfaces-2 "the UX e2e failed (Firefox, WebKit)" "$UX (Firefox, WebKit)"
fi
if want app; then
  finish_lane app "an e2e spec failed with the backend up" "start page reaches the backend, CSP boundary, offline round trip E04 web + Electron"
  # 5. backend down: the same start-page run must fail
  stop_server towhom-smoke-api
  wait_http "$API_URL/health" 2 && smoke_fail "towhom-api still answers after it was stopped"
  if (EXPECT_BACKEND=ok playwright_run down-ok playwright.config.ts e2e/start-page.spec.ts) >"$SMOKE_TMP/down-ok.log" 2>&1; then
    smoke_fail "Playwright passed with the backend stopped — the smoke would not catch a dead backend"
  fi
  (EXPECT_BACKEND=down playwright_run down playwright.config.ts e2e/start-page.spec.ts) >"$SMOKE_TMP/down.log" 2>&1 ||
    smoke_fail "Playwright: start page did not report the backend as down" "$SMOKE_TMP/down.log"
  echo "smoke: PASS with the backend stopped the run fails (start page reports data-backend=down)"
fi
# 4b, timed: with the web client still up. What is left of the self-host e2e mostly waits for mail to be sent and synced
if want surfaces; then
  if [ ${#RED[@]} -eq 0 ]; then
    wait_images
    # until every bench has seeded or ended (its process too: a mark cannot be written on a full disk)
    for b in "${BENCHES[@]}"; do
      until [ -e "$BENCH_TURNS/ready-$b" ] || [ -e "$BENCH_TURNS/done-$b" ] || ! kill -0 "${LANES[$b]}" 2>/dev/null; do sleep 0.2; done
    done
    if want bench; then touch "$BENCH_TURNS/quiet"; fi  # a step of the run: the time limit of the bench turns starts again
  fi  # after a red lane it runs at once: its own failure must show too, and the run is red whatever it measures
  start_lane feedback playwright_run feedback playwright.surfaces.config.ts --grep @timing
  finish_lane feedback "an action answered later than 50 ms, or its scenario failed" "action feedback within 50 ms (Chromium, Firefox, WebKit, Electron)"
  grep -hoE 'action feedback measured at load .*' "$(lane_log feedback)" || true
fi
stop_server towhom-smoke-web
fi

if want bench && [ ${#RED[@]} -eq 0 ]; then
  wait_images
  touch "$BENCH_TURNS/open"
  for b in "${BENCHES[@]}"; do
    log=$(lane_log "$b")
    finish_lane "$b" "the $b bench failed" "$b bench within the regression gate"
    grep -E '^(perf|startup) ' "$log" || true
  done
fi
if want selfhost; then
  finish_lane selfhost "the fresh self-host e2e failed" "fresh self-host — production compose from scratch; web client and Electron sign in with the bootstrap code, connect Stalwart, read, send"
fi
if [ ${#RED[@]} -gt 0 ]; then smoke_fail "red: ${RED[*]}"; fi
