#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# infra/compose/boot-test.sh — boots the production compose from scratch and checks it (P16.01 boot test).
#
#   bash infra/compose/boot-test.sh            # build the three images, boot, check, tear down
#   BOOT_SKIP_BUILD=1 bash infra/compose/boot-test.sh   # reuse already built images
#
# Flow: fresh secrets (init-secrets.sh) in a scratch directory → settings checked against config.schema.json
# (check-config.py, P16.10) → `docker compose build` (images
# towhom-backend:local, towhom-proxy:local, towhom-decision-model:local, the compose defaults, unless TOWHOM_*_IMAGE
# name others) →
# `up --wait` with TOWHOM_DOMAIN=localhost on free loopback ports → checks:
#   * migrate and decision-model exited 0; api, postgres and proxy are healthy; migrate printed the one-time admin
#     bootstrap code of the fresh instance once;
#   * HTTPS through the proxy: `/` and a client route answer the web client's index.html, `/api/health` and
#     `/api/v1/capabilities` answer the API (real providers, self-hosted instance), an unknown `/api/v1/…` is the
#     typed JSON 404; plain HTTP redirects to HTTPS;
#   * every container runs as a non-root uid with a read-only root file system and no capabilities, only the proxy
#     publishes ports, the data network is internal (PostgreSQL has no route out);
# and always `down -v` (containers, networks, volumes). Images built here are removed afterwards unless
# BOOT_KEEP_IMAGES=1. Exit 0 = passed, 1 = a check failed (logs printed).
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
PROJECT=${BOOT_PROJECT:-towhom-boot}
scratch=$(mktemp -d "${TMPDIR:-/tmp}/towhom-boot.XXXXXX")
export TOWHOM_SECRETS_DIR="$scratch/secrets"
export TOWHOM_DOMAIN=localhost
export TOWHOM_BIND_ADDRESS=127.0.0.1
export TOWHOM_BACKEND_IMAGE=${TOWHOM_BACKEND_IMAGE:-towhom-backend:local}
export TOWHOM_PROXY_IMAGE=${TOWHOM_PROXY_IMAGE:-towhom-proxy:local}
export TOWHOM_DECISION_MODEL_IMAGE=${TOWHOM_DECISION_MODEL_IMAGE:-towhom-decision-model:local}
free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'; }
TOWHOM_HTTP_PORT=$(free_port)
TOWHOM_HTTPS_PORT=$(free_port)
export TOWHOM_HTTP_PORT TOWHOM_HTTPS_PORT
dc() { docker compose -p "$PROJECT" -f "$HERE/compose.yaml" "$@"; }

built=0
cleanup() {
  dc down -v --remove-orphans >/dev/null 2>&1 || true
  if [ "$built" = 1 ] && [ "${BOOT_KEEP_IMAGES:-0}" != 1 ]; then
    docker image rm "$TOWHOM_BACKEND_IMAGE" "$TOWHOM_PROXY_IMAGE" "$TOWHOM_DECISION_MODEL_IMAGE" >/dev/null 2>&1 || true
  fi
  rm -rf "$scratch"
}
trap cleanup EXIT

fail() {
  echo "FAIL boot-test — $1"
  dc ps -a || true
  dc logs --no-color --tail 40 || true
  exit 1
}
step() { echo "boot-test: $1"; }

bash "$HERE/init-secrets.sh" "$TOWHOM_SECRETS_DIR" >/dev/null
python3 "$HERE/check-config.py" >/dev/null || fail "the settings fail config.schema.json (check-config.py)"
dc config -q || fail "compose config is invalid"
if [ "${BOOT_SKIP_BUILD:-0}" != 1 ]; then
  step "building images (first build is slow: Rust release build, client bundle, model download)"
  built=1
  dc build >"$scratch/build.log" 2>&1 || { tail -n 60 "$scratch/build.log"; fail "docker compose build"; }
fi
step "starting the stack on https://localhost:$TOWHOM_HTTPS_PORT"
dc up -d --wait --wait-timeout "${BOOT_WAIT_S:-300}" >"$scratch/up.log" 2>&1 || { cat "$scratch/up.log"; fail "compose up --wait"; }

state() { docker inspect -f "$1" "$(dc ps -a -q "$2")"; }
for s in migrate decision-model; do
  [ "$(state '{{.State.Status}} {{.State.ExitCode}}' "$s")" = "exited 0" ] || fail "$s did not exit 0"
done
for s in postgres api proxy; do
  [ "$(state '{{.State.Health.Status}}' "$s")" = healthy ] || fail "$s is not healthy"
done
# P16.10: a fresh instance gets its one-time admin bootstrap code, printed once by migrate (only its hash is stored).
[ "$(dc logs --no-color migrate | grep -c 'TOWHOM_BOOTSTRAP_CODE=twb_')" = 1 ] || fail "migrate printed no admin bootstrap code"

base="https://localhost:$TOWHOM_HTTPS_PORT"
fetch() { curl -sk --max-time 10 -o "$scratch/body" -w '%{http_code} %{content_type}' "$@"; }
check() {  # check PATH WANT_CODE WANT_TYPE_PREFIX BODY_SUBSTRING
  local got; got=$(fetch "$base$1") || got="000"
  [ "${got%% *}" = "$2" ] || fail "$1 answered ${got%% *}, want $2"
  case "${got#* }" in "$3"*) ;; *) fail "$1 content type ${got#* }, want $3" ;; esac
  grep -q -- "$4" "$scratch/body" || fail "$1 body lacks $4: $(head -c 300 "$scratch/body")"
}
step "checking HTTPS routes"
check / 200 text/html '<div id="root">'
check /inbox 200 text/html '<div id="root">'
check /api/health 200 application/json '"provider":"real"'
check /api/v1/capabilities 200 application/json '"official":false'
check /api/v1/no-such-route 404 application/json '"not_found"'
check / 200 text/html '<div id="root">'
asset=$(grep -o '/assets/index-[A-Za-z0-9_-]*\.js' "$scratch/body" | head -n 1)
[ -n "$asset" ] || fail "index.html names no /assets/index-*.js"
check "$asset" 200 text/javascript ''
redirect=$(curl -s --max-time 10 -o /dev/null -w '%{http_code} %{redirect_url}' "http://localhost:$TOWHOM_HTTP_PORT/inbox")
[ "$redirect" = "301 https://localhost/inbox" ] || fail "plain HTTP answered $redirect, want 301 → https"

step "checking container hardening"
for s in postgres migrate api worker proxy decision-model; do
  id=$(dc ps -a -q "$s")
  user=$(docker inspect -f '{{.Config.User}}' "$id")
  case "$user" in ''|0|0:*|root|root:*) fail "$s runs as root (user '$user')" ;; esac
  [ "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$id")" = true ] || fail "$s root file system is writable"
  [ "$(docker inspect -f '{{json .HostConfig.CapDrop}}' "$id")" = '["ALL"]' ] || fail "$s keeps capabilities"
  if [ "$s" != proxy ] && [ -n "$(docker inspect -f '{{range $p, $b := .NetworkSettings.Ports}}{{if $b}}{{$p}}{{end}}{{end}}' "$id")" ]; then
    fail "$s publishes a port"
  fi
done
[ "$(dc exec -T api id -u)" = 65532 ] || fail "api process is not uid 65532"
[ "$(docker network inspect -f '{{.Internal}}' "${PROJECT}_data")" = true ] || fail "data network is not internal"
dc exec -T postgres bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' 2>/dev/null && fail "postgres can reach the internet"

step "PASS (fresh self-hosted stack booted; web client, API and TLS proxy answer)"
