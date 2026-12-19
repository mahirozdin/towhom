#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# infra/smoke/run.sh — the verify:smoke flow (P4.05). Sourced by infra/scripts/smoke.sh, which provides
# ROOT, SMOKE_TMP, start_server, stop_server, server_logs and stops every server on exit.
#
#   1. build towhom-api; start it with the fake-provider stub on a free loopback port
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
# Every step is bounded; the first failure prints the logs and exits 1. Contract:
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
want = sys.argv[3] if len(sys.argv) > 3 else ''
end = time.monotonic() + limit
while time.monotonic() < end:
    try:
        with urllib.request.urlopen(url, timeout=2) as r:
            if want in r.read().decode('utf-8', 'replace'):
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

# 1. backend
echo "smoke: building towhom-api"
cargo build --manifest-path "$ROOT/backend/Cargo.toml" -p api --bin towhom-api >"$SMOKE_TMP/cargo-build.log" 2>&1 ||
  smoke_fail "cargo build -p api failed" "$SMOKE_TMP/cargo-build.log"
TARGET_DIR=$(cargo metadata --manifest-path "$ROOT/backend/Cargo.toml" --format-version 1 --no-deps 2>/dev/null |
  python3 -c 'import json,sys; print(json.load(sys.stdin)["target_directory"])') ||
  smoke_fail "cannot read the cargo target directory"
API_BIN="$TARGET_DIR/debug/towhom-api"
[ -x "$API_BIN" ] || smoke_fail "$API_BIN was not built"

# 2. client dependencies (fresh checkout: frozen lockfile, as verify:batch)
if [ ! -x "$CLIENT/node_modules/.bin/playwright" ] || [ ! -x "$CLIENT/node_modules/.bin/vite" ]; then
  echo "smoke: installing client dependencies"
  (cd "$ROOT" && pnpm install --frozen-lockfile --prefer-offline) >"$SMOKE_TMP/pnpm-install.log" 2>&1 ||
    smoke_fail "pnpm install --frozen-lockfile failed" "$SMOKE_TMP/pnpm-install.log"
fi

API_PORT=$(free_port) WEB_PORT=$(free_port)
API_URL="http://127.0.0.1:$API_PORT" WEB_URL="http://127.0.0.1:$WEB_PORT"

# The smoke backend is the database-free stub: a database configuration exported by the caller's shell would select
# the PostgreSQL composition root instead (P5.16), so it is removed from the process environment.
start_server towhom-smoke-api -- env -u DATABASE_URL -u DATABASE_URL_FILE \
  "$API_BIN" --fake-provider --listen "127.0.0.1:$API_PORT" ||
  smoke_fail "could not start towhom-api"
wait_http "$API_URL/health" 30 '"status":"ok"' || smoke_fail "towhom-api did not answer $API_URL/health within 30 s"
echo "smoke: backend healthy at $API_URL (fake-provider stub)"

start_server towhom-smoke-web -- env "PATH=$PATH" "TOWHOM_API_URL=$API_URL" \
  "$CLIENT/node_modules/.bin/vite" "$CLIENT" --host 127.0.0.1 --port "$WEB_PORT" --strictPort ||
  smoke_fail "could not start the web client"
wait_http "$WEB_URL/" 60 'id="root"' || smoke_fail "the web client did not serve $WEB_URL/ within 60 s"
wait_http "$WEB_URL/api/health" 15 '"status":"ok"' || smoke_fail "the web client does not proxy /api to the backend"
echo "smoke: web client at $WEB_URL"

# 3. browser, backend up
playwright_run() {  # LABEL EXPECT [SPEC…]
  local label=$1 expect=$2
  shift 2
  (cd "$CLIENT" && SMOKE_WEB_URL="$WEB_URL" SMOKE_EXPECT_BACKEND="$expect" SMOKE_OUTPUT_DIR="$SMOKE_TMP/pw-$label" \
    node_modules/.bin/playwright test "$@") >"$SMOKE_TMP/playwright-$label.log" 2>&1
}
playwright_run up ok || smoke_fail "Playwright: an e2e spec failed with the backend up" "$SMOKE_TMP/playwright-up.log"
echo "smoke: PASS start page reaches the backend, CSP boundary, offline round trip E04 web + Electron (Playwright)"

# 4. reader corpus gate on four surfaces. Firefox and WebKit are the builds pinned by @playwright/test (shared
# ~/.cache/ms-playwright; installed once here when missing); WebKit's missing host libraries come from
# infra/scripts/webkit_host.sh (no root).
(cd "$CLIENT" && node_modules/.bin/playwright install firefox webkit) >"$SMOKE_TMP/playwright-install.log" 2>&1 ||
  smoke_fail "playwright install firefox webkit failed" "$SMOKE_TMP/playwright-install.log"
(cd "$CLIENT" && SMOKE_WEB_URL="$WEB_URL" SMOKE_OUTPUT_DIR="$SMOKE_TMP/pw-corpus" \
  node_modules/.bin/playwright test -c playwright.corpus.config.ts) >"$SMOKE_TMP/playwright-corpus.log" 2>&1 ||
  smoke_fail "Playwright: the reader corpus gate failed" "$SMOKE_TMP/playwright-corpus.log"
echo "smoke: PASS reader corpus gate — golden corpus as expected + visual regression, escape probes inert, controls fire (Chromium, Firefox, WebKit, Electron)"

# 4b. UX e2e that must hold on every surface (the browsers installed in step 4)
(cd "$CLIENT" && SMOKE_WEB_URL="$WEB_URL" SMOKE_OUTPUT_DIR="$SMOKE_TMP/pw-surfaces" \
  node_modules/.bin/playwright test -c playwright.surfaces.config.ts) >"$SMOKE_TMP/playwright-surfaces.log" 2>&1 ||
  smoke_fail "Playwright: the UX e2e on four surfaces failed" "$SMOKE_TMP/playwright-surfaces.log"
echo "smoke: PASS optimistic mail actions — ≤ 50 ms feedback, undo, batch partial success, mark-read preference; search — Turkish/CJK, local first, coverage, server completion, filters; attachments and contacts — sandboxed preview, sniff check, executables never opened, correspondent history; E01 journeys — sign-in, connect, sign-out in the shipped app, read, compose, send, capability matrix (Chromium, Firefox, WebKit, Electron)"

# 4c. client performance benches (one worker: surfaces never measure each other's load). Results stay in
# $SMOKE_TMP/pw-perf only while the run lasts; the summary lines are printed from the log.
(cd "$CLIENT" && SMOKE_WEB_URL="$WEB_URL" SMOKE_OUTPUT_DIR="$SMOKE_TMP/pw-perf" \
  node_modules/.bin/playwright test -c playwright.perf.config.ts) >"$SMOKE_TMP/playwright-perf.log" 2>&1 ||
  smoke_fail "Playwright: the client performance benches failed" "$SMOKE_TMP/playwright-perf.log"
grep '^perf ' "$SMOKE_TMP/playwright-perf.log" || true
echo "smoke: PASS client performance benches — 100k-message list, open, search and scroll frame within the regression gate (Chromium, Firefox, WebKit, Electron)"

# 4d. start-up and desktop memory benches (one worker, as 4c)
(cd "$CLIENT" && SMOKE_OUTPUT_DIR="$SMOKE_TMP/pw-startup" \
  node_modules/.bin/playwright test -c playwright.startup.config.ts) >"$SMOKE_TMP/playwright-startup.log" 2>&1 ||
  smoke_fail "Playwright: the start-up and desktop memory benches failed" "$SMOKE_TMP/playwright-startup.log"
grep '^startup ' "$SMOKE_TMP/playwright-startup.log" || true
echo "smoke: PASS start-up benches — web cold first load and warm start (Chromium, Firefox, WebKit), Electron warm start and idle/active memory within the regression gate"

# 5. backend down: the same run must fail
stop_server towhom-smoke-api
wait_http "$API_URL/health" 2 && smoke_fail "towhom-api still answers after it was stopped"
if playwright_run down-ok ok e2e/start-page.spec.ts; then
  smoke_fail "Playwright passed with the backend stopped — the smoke would not catch a dead backend"
fi
playwright_run down down e2e/start-page.spec.ts || smoke_fail "Playwright: start page did not report the backend as down" "$SMOKE_TMP/playwright-down.log"
echo "smoke: PASS with the backend stopped the run fails (start page reports data-backend=down)"

# 6. fresh self-host e2e against the production compose (its own stack, images and teardown)
bash "$ROOT/infra/compose/e2e/run.sh" >"$SMOKE_TMP/selfhost-e2e.log" 2>&1 ||
  smoke_fail "the fresh self-host e2e failed" "$SMOKE_TMP/selfhost-e2e.log"
grep -E '^selfhost' "$SMOKE_TMP/selfhost-e2e.log" | tail -n 4 || true
echo "smoke: PASS fresh self-host — production compose from scratch; web client and Electron sign in with the bootstrap code, connect Stalwart, read, send"
