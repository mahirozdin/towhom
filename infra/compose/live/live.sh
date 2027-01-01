#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# infra/compose/live/live.sh — the stack of a live acceptance run (P23.01, docs/development/live-mvp/p23-live-acceptance.md):
# the production compose with a test identity provider, on loopback, against a REAL mail provider. Started by a person only:
# it is no part of verify:batch, verify:smoke or CI. The privacy rules of docs/quality/live-gmail-2026-12-24.md bind every run.
#
#   live.sh up                         check .env.live, build the images, start the stack; prints its address and nothing else
#   live.sh status                     service states, number of messages in the ToWhom database, time left of the keepalive
#   live.sh walk [web|desktop|end [STEP]]  the acceptance spec on that surface, `end` = step 32 (default: all three); needs a
#                                      snapshot (gmail_audit.py). The step's number alone goes to the terminal
#   live.sh down                       containers, volumes, networks, images and state; fails when anything is left
#
# --local after the command (P23.05): steps 1–8, which could lock, train or bulk-change a real account, and steps 9–33 without
# one (P23.09). Its stack is towhom-live-local, with the synthetic mail server of the self-host e2e; it neither needs nor reads
# .env.live. Both stacks can stand side by side.
#
# Everything a run writes is in infra/compose/live/.state/ (.state-local/), 0700, git-ignored, outside the Docker build
# context. `up` puts the one-time setup code there (setup-code). Exit 2 = refused before anything was changed.
#
# The project names, the image tags and the locks are fixed and no variable changes them: whatever runs under these names
# is a stack of this kit. One checkout never takes down the stack of another one (label towhom.live.state).
set -euo pipefail

LIVE=$(cd "$(dirname "$0")" && pwd -P)
COMPOSE_DIR=$(cd "$LIVE/.." && pwd -P)
ROOT=$(cd "$COMPOSE_DIR/../.." && pwd -P)
command=${1:-}
[ $# -eq 0 ] || shift
suffix=''
if [ "${1:-}" = --local ]; then suffix=-local; shift; fi
STATE="$LIVE/.state$suffix"
PROJECT=towhom-live$suffix
LOCK=/tmp/$PROJECT.lock
KEEPALIVE_S=43200
IMAGES=("towhom-backend:live$suffix" "towhom-proxy:live$suffix" "towhom-decision-model:live$suffix")
OVERLAYS=(-f "$LIVE/compose.live.yaml")
[ -z "$suffix" ] || OVERLAYS=(-f "$COMPOSE_DIR/e2e/compose.e2e.yaml" -f "$LIVE/compose.local.yaml")
# shellcheck source=infra/compose/e2e/mail-server.sh
. "$COMPOSE_DIR/e2e/mail-server.sh"
umask 077

# Neither the operator's own ToWhom settings nor a mail credential exported in this shell reaches Docker.
while IFS= read -r name; do unset "$name"; done < <(compgen -e | grep -E '^(TOWHOM_|COMPOSE_)' || true)

say() { echo "live: $1" >&2; }
refuse() { say "refused — $1"; exit 2; }

reserve() {
  command -v flock >/dev/null 2>&1 || refuse "flock (util-linux) is required"
  [ -e "$LOCK" ] || (umask 022 && : >>"$LOCK") 2>/dev/null || true
  exec {lock_fd}<"$LOCK" || refuse "cannot open $LOCK"
  flock -n "$lock_fd" || refuse "another live.sh up or down is running"
}

# What the project has: containers, volumes and networks, one "kind id" per line.
project_parts() {
  local kind list ids id
  for kind in container volume network; do
    case $kind in container) list=(ps -aq) ;; *) list=("$kind" ls -q) ;; esac
    ids=$(docker "${list[@]}" --filter "label=com.docker.compose.project=$PROJECT" 2>/dev/null) || return 1
    for id in $ids; do echo "$kind $id"; done
  done
}

# The checkouts (their state directories) that the project's containers, volumes and networks name.
project_owners() {
  local filter="label=com.docker.compose.project=$PROJECT" format='{{.Label "towhom.live.state"}}'
  { docker ps -a --filter "$filter" --format "$format" && docker volume ls --filter "$filter" --format "$format" &&
    docker network ls --filter "$filter" --format "$format"; } 2>/dev/null | sort -u
}

require_own_stack() {
  local parts owners
  parts=$(project_parts) || refuse "Docker does not answer"
  owners=$(project_owners) || refuse "Docker does not answer"
  if [ -n "$parts" ] && [ "$owners" != "$STATE" ]; then
    refuse "the stack $PROJECT does not belong to this checkout (${owners:-it carries no owner label}); use live.sh there"
  fi
  [ -n "$parts" ]
}

keepalives() { docker ps -aq --filter "label=towhom.live.keepalive=$STATE" 2>/dev/null; }

random() { python3 -c 'import secrets; print(secrets.token_hex(16))'; }
free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'; }

# A /24 in 10.232.0.0/16 that no Docker network and no host route uses (the self-host e2e takes its own from 10.231).
free_subnet() {
  python3 - <<'PY'
import ipaddress, json, subprocess
out = lambda *a: subprocess.run(a, capture_output=True, text=True, check=True).stdout
used = []
ids = out('docker', 'network', 'ls', '-q').split()
for net in json.loads((ids and out('docker', 'network', 'inspect', *ids)) or '[]'):
    used += [ipaddress.ip_network(c['Subnet'], strict=False) for c in (net.get('IPAM') or {}).get('Config') or [] if c.get('Subnet')]
for line in out('ip', '-4', 'route').splitlines():
    if '/' in line.split(' ')[0]:
        used.append(ipaddress.ip_network(line.split(' ')[0], strict=False))
free = (n for n in ipaddress.ip_network('10.232.0.0/16').subnets(new_prefix=24) if not any(n.overlaps(u) for u in used))
print(next(free))
PY
}

# The settings of the compose files, from .state/ports: every command after `up` agrees with it.
stack_env() {
  local key value
  while IFS='=' read -r key value; do
    [[ "$value" =~ ^[0-9./]+$ ]] || return 1
    case $key in
      http) export TOWHOM_HTTP_PORT=$value ;;
      https) export TOWHOM_HTTPS_PORT=$value ;;
      idp) export TOWHOM_LIVE_IDP_PORT=$value ;;
      subnet) export TOWHOM_LIVE_EGRESS_SUBNET=$value ;;
      *) return 1 ;;
    esac
  done 2>/dev/null <"$STATE/ports" || return 1
  export TOWHOM_LIVE_STATE=$STATE TOWHOM_SECRETS_DIR=$STATE/secrets
  export TOWHOM_DOMAIN=localhost TOWHOM_BIND_ADDRESS=127.0.0.1 TOWHOM_CORS_ORIGINS=app://towhom
  export TOWHOM_BACKEND_IMAGE=${IMAGES[0]} TOWHOM_PROXY_IMAGE=${IMAGES[1]} TOWHOM_DECISION_MODEL_IMAGE=${IMAGES[2]}
  [ -n "$suffix" ] || return 0
  STALWART_ADMIN=$(cat "$STATE/mail-admin") && E2E_MAIL_PASSWORD=$(cat "$STATE/mail-password") || return 1
  export STALWART_ADMIN E2E_MAIL_PASSWORD TOWHOM_E2E_STALWART_ADMIN=$STALWART_ADMIN TOWHOM_E2E_DIR=$STATE/pki
  export TOWHOM_E2E_IDP_PORT=$TOWHOM_LIVE_IDP_PORT TOWHOM_E2E_EGRESS_SUBNET=$TOWHOM_LIVE_EGRESS_SUBNET
}

# --env-file: without it Compose reads infra/compose/.env, the settings of a real deployment.
dc() { docker compose -p "$PROJECT" --env-file /dev/null -f "$COMPOSE_DIR/compose.yaml" "${OVERLAYS[@]}" "$@"; }

# Removes the keepalive containers; prints what is left. An error of `docker rm` alone proves nothing (the container may have
# ended by itself), so Docker is asked again. After a success it is not: with the last container gone this host may stop dockerd.
remove_keepalives() {
  local ids try
  for try in 1 2 3 4; do
    ids=$(keepalives) || { echo "keepalive container unknown (Docker does not answer)"; return; }
    [ -n "$ids" ] || return 0
    [ "$try" -lt 4 ] || break
    # shellcheck disable=SC2086 # one word per container
    ! docker rm -f $ids >/dev/null 2>&1 || return 0
    sleep 0.5
  done
  echo "keepalive container ${ids//$'\n'/ }"
}

# Takes everything away and says what is left. Without compose files: it works from the project's labels, whatever is
# missing in .state (and from /, where Compose finds no compose.yaml of its own accord).
teardown() {
  local left='' image parts keepalive
  (cd / && docker compose -p "$PROJECT" --env-file /dev/null down -v --remove-orphans) >/dev/null 2>&1 || true
  docker image rm "${IMAGES[@]}" >/dev/null 2>&1 || true
  rm -rf "$STATE"
  parts=$(project_parts) || parts='Docker does not answer'
  for image in "${IMAGES[@]}"; do
    [ -z "$(docker image ls -q --filter "reference=$image" 2>/dev/null)" ] || left+=" image $image"
  done
  # last: the teardown needs dockerd too, and this host stops it while no container runs
  keepalive=$(remove_keepalives)
  [ -z "$keepalive" ] || left+=" $keepalive"
  [ ! -e "$STATE" ] || left+=" $STATE"
  left="${parts//$'\n'/ }$left"
  [ -z "${left// /}" ] || { say "left behind: $left"; return 1; }
}

child=''
long() {  # LOG COMMAND… — waits for it so that a signal is answered at once; the lock is not handed on
  local log=$1; shift
  "$@" >"$log" 2>&1 {lock_fd}<&- &
  child=$!
  local rc=0
  wait "$child" || rc=$?
  child=''
  return "$rc"
}

fail() {  # REASON [LOG]
  local last=''
  [ -z "${2:-}" ] || last=$(grep -v '^[[:space:]]*$' "$2" 2>/dev/null | tail -n 1 | cut -c1-300) || true
  say "FAIL — $1${last:+: $last}"
  exit 1
}

undo_up() {
  local rc=$?
  trap '' INT TERM HUP
  if [ -n "$child" ]; then kill -TERM "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true; fi
  [ "$rc" -eq 0 ] || { teardown || true; }
  exit "$rc"
}

start_keepalive() {  # as in e2e/run.sh: this host stops dockerd while no container runs, and a build does not count as one
  local image
  image=$(sed -n 's/^ *image: \(node:[^ ]*@sha256:[0-9a-f]*\) *$/\1/p' "$LIVE/compose.live.yaml")  # the identity provider's image, the same in both stacks
  for _ in 1 2 3; do
    docker run -d --rm --init --name "$PROJECT-keepalive-$(python3 -c 'import secrets; print(secrets.token_hex(8))')" \
      --label t3.project=towhom --label "towhom.live.keepalive=$STATE" --network none --entrypoint "" \
      "$image" sleep "$KEEPALIVE_S" >"$STATE/keepalive.log" 2>&1 {lock_fd}<&- && return 0
    sleep 2
  done
  return 1
}

cmd_up() {
  [ -n "$suffix" ] || python3 "$LIVE/live_env.py" check || exit 2
  reserve
  local parts subnet code
  parts=$(project_parts) || refuse "Docker does not answer"
  [ -z "$parts" ] || refuse "the project $PROJECT already exists (${parts//$'\n'/, }); live.sh down${suffix:+ --local} in its checkout removes it"
  [ ! -e "$STATE" ] || refuse "$STATE is left from an earlier run; live.sh down${suffix:+ --local} removes it"

  trap undo_up EXIT
  trap 'say "interrupted"; exit 130' INT
  trap 'say "interrupted"; exit 143' TERM HUP
  mkdir -m 0700 "$STATE"
  start_keepalive || fail "could not start the keepalive container" "$STATE/keepalive.log"
  subnet=$(free_subnet 2>/dev/null) || fail "no free network in 10.232.0.0/16"
  printf 'http=%s\nhttps=%s\nidp=%s\nsubnet=%s\n' "$(free_port)" "$(free_port)" "$(free_port)" "$subnet" >"$STATE/ports"
  if [ -n "$suffix" ]; then  # synthetic, for this stack only
    printf 'admin:%s\n' "$(random)" >"$STATE/mail-admin"
    printf 'local-%s\n' "$(random)" >"$STATE/mail-password"
    cp "$STATE/mail-password" "$STATE/peer-password"  # step 2 changes the first one
  fi
  stack_env || fail "the settings of the stack could not be written"
  test_certificates "$STATE/pki" 'ToWhom live test CA' idp 'DNS:idp.towhom.test,DNS:localhost' ${suffix:+mail DNS:mail.towhom.test} >"$STATE/pki.log" 2>&1 || fail "openssl" "$STATE/pki.log"
  bash "$COMPOSE_DIR/init-secrets.sh" "$TOWHOM_SECRETS_DIR" >"$STATE/secrets.log" 2>&1 || fail "init-secrets.sh" "$STATE/secrets.log"
  # it refuses the names it does not know, and the overlays' own are none of its business
  local name others=()
  while IFS= read -r name; do others+=(-u "$name"); done < <(compgen -e | grep -E '^TOWHOM_(LIVE|E2E)_')
  env "${others[@]}" python3 "$COMPOSE_DIR/check-config.py" >"$STATE/check-config.log" 2>&1 || fail "check-config.py" "$STATE/check-config.log"
  say "building the images (the first build is slow)"
  long "$STATE/build.log" dc build || fail "docker compose build" "$STATE/build.log"
  say "starting the stack"
  long "$STATE/up.log" dc up -d --wait --wait-timeout 300 || fail "docker compose up" "$STATE/up.log"
  code=$(dc logs --no-color migrate 2>/dev/null | grep -o 'TOWHOM_BOOTSTRAP_CODE=twb_[A-Za-z0-9_-]*' | head -n 1 | cut -d= -f2) || true
  [ -n "$code" ] || fail "migrate printed no setup code"
  if [ -n "$suffix" ]; then
    say "setting up the mail server"
    long "$STATE/provision.log" provision_mail_server "$STATE/pki" || fail "setting up the mail server" "$STATE/provision.log"
  fi
  printf '%s\n' "$code" >"$STATE/setup-code"
  printf 'https://localhost:%s\n' "$TOWHOM_HTTPS_PORT" >"$STATE/url"
  say "ready; the setup code is in $STATE/setup-code"
  cat "$STATE/url"
}

running_stack() {
  require_own_stack && stack_env && [ -n "$(dc ps -q --status running api 2>/dev/null)" ]
}

cmd_status() {
  running_stack || { say "no live stack is running from this checkout"; exit 1; }
  local id started left
  dc ps -a --format '{{.Service}} {{.Status}}'
  echo "messages $(dc exec -T postgres psql -U towhom_owner -d towhom -Atc 'SELECT count(*) FROM messages' 2>/dev/null || echo unknown)"
  id=$(keepalives | head -n 1)
  started=$([ -z "$id" ] || docker inspect -f '{{.State.StartedAt}}' "$id" 2>/dev/null) || true
  if [ -n "$started" ]; then
    left=$(($(date -d "$started" +%s) + KEEPALIVE_S - $(date +%s)))
    echo "keepalive $((left / 3600)) h $((left % 3600 / 60)) min left"
  else
    echo "keepalive gone"
  fi
}

cmd_walk() {
  local surfaces=() only=() run=() s
  case "${1:-}" in
    '') surfaces=(web desktop end) ;;
    web | desktop | end) surfaces=("$1") ;;
    *) refuse "walk takes web, desktop or end" ;;
  esac
  if [ -n "${2:-}" ]; then
    [[ "$2" =~ ^[0-9]{1,2}$ ]] || refuse "a step is a number"
    only=(--grep "\\b$2 \\[")
  fi
  running_stack || refuse "no such stack is running from this checkout (live.sh up${suffix:+ --local})"
  if [ -n "$suffix" ]; then
    export LIVE_LOCAL=1
  else
    unset LIVE_LOCAL
    [ -s "$STATE/snapshot.json" ] || refuse "no snapshot of the mailbox (gmail_audit.py snapshot)"
    run=(python3 "$LIVE/live_env.py" exec --)
  fi
  mkdir -p "$STATE/tmp"
  eval "$(python3 "$ROOT/infra/scripts/toolchain.py" env 2>/dev/null)" || true
  # a socket path holds about 100 characters, fewer than a checkout may take: a short name for .state/tmp
  short=$(mktemp -d /tmp/towhom-live.XXXXXX)
  trap 'rm -f "$short/t"; rmdir "$short"' EXIT
  ln -s "$STATE/tmp" "$short/t"
  cd "$ROOT/apps/client"
  for s in "${surfaces[@]}"; do
    # standard output is the reporter's (step number, pass or fail); what else is said may hold mail and stays in .state
    LIVE_STATE_DIR="$STATE" TMPDIR="$short/t" "${run[@]}" \
      node_modules/.bin/playwright test -c playwright.live.config.ts --project "$s" "${only[@]}" 2>>"$STATE/walk.log" ||
      { say "FAIL — walk $s (details, which may hold mail: $STATE)"; exit 1; }
  done
}

cmd_down() {
  reserve
  require_own_stack || say "no stack of this checkout; removing what is left"
  trap '' INT TERM HUP  # half a teardown would leave the credential's database behind
  teardown || exit 1
  say "removed"
}

case "$command" in
  up) cmd_up ;;
  status) cmd_status ;;
  walk) cmd_walk "$@" ;;
  down) cmd_down ;;
  *) echo "usage: live.sh up | status | walk | down [--local] [web|desktop|end [STEP]]" >&2; exit 2 ;;
esac
