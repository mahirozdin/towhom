#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# infra/compose/trial/trial.sh — the owner's trial of ToWhom on this machine (P23.04, guide:
# docs/self-hosting/deployment.md#trial-on-one-machine): the production compose behind a passphrase, reachable from the
# owner's own devices through Tailscale Serve and from nowhere else.
#
#   trial.sh up [--port N]   asks for a passphrase the first time (or reads one line from standard input), builds, starts,
#                            opens https://<this machine>:N in the private network (default 9443) and prints that address.
#                            The port is kept: devices store the address.
#   trial.sh status          the address and whether it is open, service states, number of messages
#   trial.sh down            closes the address and stops the services; mail data, secrets and images stay for the next `up`
#   trial.sh down --purge    also removes the volumes, the secrets and the images; there is no way back
#
# It is not a permanent installation: there is no backup, and every process of this user can read the secrets in
# infra/compose/trial/.state/ (0700, git-ignored). Without that directory the stored mail credential cannot be decrypted, so
# `up` refuses a linked worktree, which is deleted with its branch.
#
# Tailscale Serve is shared with other projects of the machine: only the entry of the trial's own port is added and removed,
# and a port that is in use is refused. The trial is never opened to the internet. Exit 2 = refused, nothing was changed.
set -euo pipefail

TRIAL=$(cd "$(dirname "$0")" && pwd -P)
COMPOSE_DIR=$(cd "$TRIAL/.." && pwd -P)
STATE="$TRIAL/.state"
PROJECT=towhom-trial
LOCK=/tmp/$PROJECT.lock
DEFAULT_PORT=9443
FUNNEL_PORTS=' 443 8443 10000 ' # Tailscale can open these to the internet
IMAGES=(towhom-backend:trial towhom-proxy:trial towhom-decision-model:trial)
# shellcheck source=infra/compose/e2e/mail-server.sh
. "$COMPOSE_DIR/e2e/mail-server.sh" # test_certificates
umask 077

# The operator's own ToWhom settings do not reach this stack.
while IFS= read -r name; do unset "$name"; done < <(compgen -e | grep -E '^(TOWHOM_|COMPOSE_)' || true)

say() { echo "trial: $1" >&2; }
refuse() { say "refused — $1"; exit 2; }
usage() { echo "usage: trial.sh up [--port N] | status | down [--purge]" >&2; exit 2; }

reserve() {
  command -v flock >/dev/null 2>&1 || refuse "flock (util-linux) is required"
  [ -e "$LOCK" ] || (umask 022 && : >>"$LOCK") 2>/dev/null || true
  exec {lock_fd}<"$LOCK" || refuse "cannot open $LOCK"
  flock -n "$lock_fd" || refuse "another trial.sh up or down is running"
}

# --- Docker: what the project has, by its labels

parts() {  # KIND… — "kind id" per line
  local kind list ids id
  for kind in "$@"; do
    case $kind in container) list=(ps -aq) ;; *) list=("$kind" ls -q) ;; esac
    ids=$(docker "${list[@]}" --filter "label=com.docker.compose.project=$PROJECT" 2>/dev/null) || return 1
    for id in $ids; do echo "$kind $id"; done
  done
}

require_own() {  # refuses the trial of another checkout
  local filter="label=com.docker.compose.project=$PROJECT" format='{{.Label "towhom.trial.state"}}' owners
  owners=$({ docker ps -a --filter "$filter" --format "$format" && docker volume ls --filter "$filter" --format "$format" &&
    docker network ls --filter "$filter" --format "$format"; } 2>/dev/null | sort -u) || refuse "Docker does not answer"
  [ -z "$owners" ] || [ "$owners" = "$STATE" ] || refuse "the trial on this machine belongs to another checkout ($owners); use trial.sh there"
}

# --env-file: without it Compose reads infra/compose/.env, the settings of a real deployment.
dc() { docker compose -p "$PROJECT" --env-file /dev/null -f "$COMPOSE_DIR/compose.yaml" -f "$TRIAL/compose.trial.yaml" "$@"; }

# --- Tailscale Serve

tailnet_host() {
  tailscale status --json 2>/dev/null | python3 -c '
import json, re, sys
s = json.load(sys.stdin)
host = s["Self"]["DNSName"].rstrip(".")
if s["BackendState"] != "Running" or host not in (s.get("CertDomains") or []) or not re.fullmatch(r"[a-z0-9.-]+", host):
    sys.exit(1)
print(host)' 2>/dev/null
}

# PORT TARGET — free, ours (exactly: this port shows TARGET to the private network) or taken. Entries of other sessions
# ("Foreground") and a port once opened to the internet ("AllowFunnel") count as taken.
serve_state() {
  tailscale serve status --json 2>/dev/null | python3 -c '
import json, sys
port, target = sys.argv[1:]
config = json.load(sys.stdin) or {}
def uses(c):
    return port in (c.get("TCP") or {}) or any(k.endswith(":" + port) for m in ("Web", "AllowFunnel") for k in c.get(m) or {})
web = [v for k, v in (config.get("Web") or {}).items() if k.endswith(":" + port)]
funnel = any(on and k.endswith(":" + port) for k, on in (config.get("AllowFunnel") or {}).items())
other = any(uses(c) for c in (config.get("Foreground") or {}).values())
mine = (config.get("TCP") or {}).get(port) == {"HTTPS": True} and web == [{"Handlers": {"/": {"Proxy": target}}}]
print("ours" if mine and not funnel and not other else "taken" if uses(config) or other else "free")' "$1" "$2" 2>/dev/null
}

# Removes the entry when it is still the trial's own. Prints what may be left open.
close_address() {
  [ -s "$STATE/settings" ] && load_settings || return 0
  case $(serve_state "$port" "$target") in
    ours) tailscale serve "--https=$port" off >/dev/null 2>&1 || true ;;
    free) return 0 ;;
    taken) say "port $port of Tailscale Serve is not the trial's any more; left as it is"; return 0 ;;
  esac
  [ "$(serve_state "$port" "$target")" = free ] || echo "the Tailscale Serve entry of port $port"
}

# --- settings: the public port (kept) and the loopback port behind it (new at every `up`)

port='' loopback='' target=''
load_settings() {
  local key value
  while IFS='=' read -r key value; do
    [[ "$value" =~ ^[0-9]+$ ]] || return 1
    case $key in port) port=$value ;; loopback) loopback=$value ;; *) return 1 ;; esac
  done <"$STATE/settings"
  target="http://127.0.0.1:$loopback"
  [ -n "$port" ] && [ -n "$loopback" ]
}

stack_env() {  # HOST
  export TOWHOM_TRIAL_ORIGIN="https://$1:$port" TOWHOM_TRIAL_STATE=$STATE TOWHOM_TRIAL_LOOPBACK_PORT=$loopback
  export TOWHOM_DOMAIN=$1 TOWHOM_SECRETS_DIR=$STATE/secrets
  export TOWHOM_BACKEND_IMAGE=${IMAGES[0]} TOWHOM_PROXY_IMAGE=${IMAGES[1]} TOWHOM_DECISION_MODEL_IMAGE=${IMAGES[2]}
}

# Below the range the kernel hands out by itself: after a reboot no other program sits on it before the proxy is back.
free_port() {
  python3 -c '
import random, socket
for port in random.sample(range(20000, 30000), 200):
    with socket.socket() as s:
        try:
            s.bind(("127.0.0.1", port))
        except OSError:
            continue
    print(port)
    break
else:
    raise SystemExit(1)'
}

# Standard input → the line idp.mjs reads. The passphrase is on no command line and in no file.
hash_passphrase() {
  # shellcheck disable=SC2016 # Python, not shell
  python3 -c '
import base64, hashlib, os, sys, unicodedata
text = unicodedata.normalize("NFKC", sys.stdin.buffer.read().decode("utf-8"))
symbol = any(unicodedata.category(c)[0] in "PS" for c in text)
if not 8 <= len(text) <= 256 or not (symbol and any(c.isupper() for c in text) and any(c.islower() for c in text)):
    sys.exit(1)
b64 = lambda b: base64.urlsafe_b64encode(b).rstrip(b"=").decode()
n, r, p, salt = 2 ** 15, 8, 3, os.urandom(16)
key = hashlib.scrypt(text.encode(), salt=salt, n=n, r=r, p=p, maxmem=2 ** 27, dklen=32)
print(f"scrypt${n}${r}${p}${b64(salt)}${b64(key)}")' 2>/dev/null
}

ask_passphrase() {
  local first='' second=''
  if [ -t 0 ]; then
    IFS= read -rsp 'New passphrase for the trial (8 characters or more, with a capital letter, a small letter and a symbol): ' first && echo >&2
    IFS= read -rsp 'Once more: ' second && echo >&2
    [ "$first" = "$second" ] || refuse "the two entries of the passphrase differ"
  else
    IFS= read -r first || true
  fi
  passphrase_hash=$(printf '%s' "$first" | hash_passphrase) ||
    refuse "the trial needs a passphrase of 8 to 256 characters with a capital letter, a small letter and a symbol such as ! @ # * -"
}

# --- keepalive: this host stops dockerd while no container runs, and a build does not count as one

keepalives() { docker ps -aq --filter "label=towhom.trial.keepalive=$STATE" 2>/dev/null; }
start_keepalive() {
  local image
  image=$(sed -n 's/^ *image: \(node:[^ ]*@sha256:[0-9a-f]*\) *$/\1/p' "$TRIAL/compose.trial.yaml")
  for _ in 1 2 3; do
    docker run -d --rm --init --label t3.project=towhom --label "towhom.trial.keepalive=$STATE" --network none --entrypoint "" \
      "$image" sleep 7200 >"$STATE/keepalive.log" 2>&1 {lock_fd}<&- && return 0
    sleep 2
  done
  return 1
}
stop_keepalive() {
  local ids
  ids=$(keepalives) || return 0  # it ends by itself after two hours
  # shellcheck disable=SC2086 # one word per container
  [ -z "$ids" ] || docker rm -f $ids >/dev/null 2>&1 || true
}

# --- taking down

# [purge] — the address first, so that nobody reaches a half stopped trial. Works without compose files, from / where
# Compose finds none. The state directory goes last and only after everything else: a second try still knows the port.
teardown() {
  local left='' rest open image kinds=(container network) flags=(--remove-orphans)
  if [ "${1:-}" = purge ]; then kinds+=(volume); flags+=(-v); fi
  open=$(close_address)
  [ -z "$open" ] || left+=" $open"
  (cd / && docker compose -p "$PROJECT" --env-file /dev/null down "${flags[@]}") >/dev/null 2>&1 || true
  rest=$(parts "${kinds[@]}") || rest='Docker does not answer'
  left+="${rest:+ ${rest//$'\n'/ }}"
  if [ "${1:-}" = purge ]; then
    docker image rm "${IMAGES[@]}" >/dev/null 2>&1 || true
    for image in "${IMAGES[@]}"; do
      [ -z "$(docker image ls -q --filter "reference=$image" 2>/dev/null)" ] || left+=" image $image"
    done
  fi
  stop_keepalive
  if [ "${1:-}" = purge ] && [ -z "$left" ]; then rm -rf "$STATE"; fi
  [ -z "$left" ] || { say "left behind:$left"; return 1; }
}

child=''
long() {  # LOG COMMAND… — waits for it so that a signal is answered at once; the lock is not handed on
  local log=$1 rc=0; shift
  "$@" >"$log" 2>&1 {lock_fd}<&- &
  child=$!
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
  [ "$rc" -eq 0 ] || teardown "$undo" || true
  exit "$rc"
}

cmd_up() {
  local wanted='' host found others=() name code passphrase_hash=''
  if [ $# -gt 0 ]; then { [ $# -eq 2 ] && [ "$1" = --port ]; } || usage; wanted=$2; fi
  [ -z "$wanted" ] || { [[ "$wanted" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$wanted" -le 65535 ]; } || refuse "--port takes a port number"
  # Funnel is switched on per port, not per path: another project that opens one of these later would open the trial with it
  [[ "$FUNNEL_PORTS" != *" $wanted "* ]] || [ -z "$wanted" ] || refuse "Tailscale can open port $wanted to the internet; choose another one with --port"
  [ "$(git -C "$TRIAL" rev-parse --path-format=absolute --git-dir 2>/dev/null)" = \
    "$(git -C "$TRIAL" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" ] ||
    refuse "this is a linked worktree; the trial's secrets would be deleted with it. Use the main checkout"
  reserve
  require_own
  found=$(parts container network) || refuse "Docker does not answer"
  [ -z "$found" ] || refuse "the trial is there already (trial.sh status); trial.sh down first"
  undo=''
  if [ -s "$STATE/settings" ]; then
    load_settings || refuse "$STATE/settings cannot be read"
    [ -z "$wanted" ] || [ "$wanted" = "$port" ] || refuse "this trial has port $port, which its devices have stored; only down --purge gives it up"
  else
    found=$(parts volume) || refuse "Docker does not answer"
    [ -z "$found" ] && [ ! -e "$STATE" ] || refuse "data of an earlier trial is there, only $STATE/settings is missing: two lines, port=<the port of its address, $DEFAULT_PORT unless you chose one> and loopback=<any free port>. Write them to keep the data; trial.sh down --purge deletes it for good"
    port=${wanted:-$DEFAULT_PORT} undo=purge
  fi
  host=$(tailnet_host) || refuse "Tailscale is not running here, or HTTPS certificates are not switched on for the private network"
  case $(serve_state "$port" "$target") in
    free) [ -z "$(ss -H -ltn "sport = :$port" 2>/dev/null)" ] || refuse "port $port is in use on this machine; choose another one with --port" ;;
    ours) ;;  # left from a `down` that could not reach Tailscale
    taken) refuse "port $port of Tailscale Serve belongs to something else; choose another one with --port" ;;
    *) refuse "Tailscale Serve does not answer" ;;
  esac
  [ -s "$STATE/secrets/trial_passphrase" ] || ask_passphrase

  trap undo_up EXIT
  trap 'say "interrupted"; exit 130' INT
  trap 'say "interrupted"; exit 143' TERM HUP
  [ -d "$STATE" ] || mkdir -m 0700 "$STATE"
  # a leftover entry of ours points at the old loopback port
  [ -z "$(close_address)" ] || fail "the old Tailscale Serve entry of port $port could not be removed"
  loopback=$(free_port) || fail "no free loopback port"
  target="http://127.0.0.1:$loopback"
  # first beside it: on a full disk the old settings stay, and with them the way to the data
  { printf 'port=%s\nloopback=%s\n' "$port" "$loopback" >"$STATE/settings.new" && [ -s "$STATE/settings.new" ] &&
    mv "$STATE/settings.new" "$STATE/settings"; } || fail "$STATE/settings could not be written"
  # the containers read their files from here: the checkout moves on while the trial runs, its images do not
  { mkdir -p "$STATE/files" && cp "$TRIAL/idp.mjs" "$TRIAL/Caddyfile" "$STATE/files/" && chmod 0644 "$STATE/files/"*; } ||
    fail "$STATE/files could not be written"
  stack_env "$host"
  start_keepalive || fail "could not start the keepalive container" "$STATE/keepalive.log"
  bash "$COMPOSE_DIR/init-secrets.sh" "$TOWHOM_SECRETS_DIR" >"$STATE/secrets.log" 2>&1 || fail "init-secrets.sh" "$STATE/secrets.log"
  if [ -n "$passphrase_hash" ]; then
    # like the other secret files: readable by the container's user, kept from others by the 0700 directory
    printf '%s\n' "$passphrase_hash" >"$TOWHOM_SECRETS_DIR/trial_passphrase" && chmod 0644 "$TOWHOM_SECRETS_DIR/trial_passphrase"
  fi
  rm -rf "$STATE/pki"  # new at every `up`; only this stack's own proxy and API trust it
  CERTIFICATE_DAYS=3650 test_certificates "$STATE/pki" 'ToWhom trial CA' idp 'DNS:idp.towhom.test' >"$STATE/pki.log" 2>&1 || fail "openssl" "$STATE/pki.log"
  # it refuses the names it does not know, and the overlay's own are none of its business
  while IFS= read -r name; do others+=(-u "$name"); done < <(compgen -e | grep -E '^TOWHOM_TRIAL_')
  env "${others[@]}" python3 "$COMPOSE_DIR/check-config.py" >"$STATE/check-config.log" 2>&1 || fail "check-config.py" "$STATE/check-config.log"
  say "building the images (the first build is slow)"
  long "$STATE/build.log" dc build || fail "docker compose build" "$STATE/build.log"
  say "starting the services"
  long "$STATE/up.log" dc up -d --wait --wait-timeout 300 || fail "docker compose up" "$STATE/up.log"
  code=$(dc logs --no-color migrate 2>/dev/null | grep -o 'TOWHOM_BOOTSTRAP_CODE=twb_[A-Za-z0-9_-]*' | head -n 1 | cut -d= -f2) || true
  [ -z "$code" ] || printf '%s\n' "$code" >"$STATE/setup-code"
  [ -s "$STATE/setup-code" ] || fail "migrate printed no setup code"
  tailscale serve --bg "--https=$port" "$target" >"$STATE/serve.log" 2>&1 </dev/null || fail "tailscale serve" "$STATE/serve.log"
  [ "$(serve_state "$port" "$target")" = ours ] || fail "Tailscale Serve does not show the trial, or shows it to the internet"
  stop_keepalive
  [ "$(systemctl is-enabled docker.service 2>/dev/null)" != disabled ] ||
    say "note: Docker does not start with this machine, so after a reboot the trial is away until something uses Docker; 'sudo systemctl enable docker.service' changes that"
  say "ready; the first sign-in also needs the setup code in $STATE/setup-code"
  echo "$TOWHOM_TRIAL_ORIGIN"
}

cmd_status() {
  local host open=closed
  [ $# -eq 0 ] || usage
  require_own
  { [ -s "$STATE/settings" ] && load_settings; } || { say "there is no trial in this checkout"; exit 1; }
  host=$(tailnet_host) || { say "Tailscale is not running here"; host=unknown; }
  case $(serve_state "$port" "$target") in ours) open=open ;; taken) open='NOT the trial: another entry has this port' ;; esac
  echo "address https://$host:$port $open"
  stack_env "$host"
  [ -n "$(dc ps -q --status running api 2>/dev/null)" ] || { say "the services are not running"; exit 1; }
  dc ps -a --format '{{.Service}} {{.Status}}'
  echo "messages $(dc exec -T postgres psql -U towhom_owner -d towhom -Atc 'SELECT count(*) FROM messages' 2>/dev/null || echo unknown)"
}

cmd_down() {
  local purge=''
  case "$*" in '') ;; --purge) purge=purge ;; *) usage ;; esac
  reserve
  require_own
  trap '' INT TERM HUP  # half a teardown would leave the address open
  teardown "$purge" || exit 1
  if [ -n "$purge" ]; then say "removed, with its data"; else say "stopped; its data and secrets stay for the next up"; fi
}

command=${1:-}
[ $# -eq 0 ] || shift
case "$command" in
  up) cmd_up "$@" ;;
  status) cmd_status "$@" ;;
  down) cmd_down "$@" ;;
  *) usage ;;
esac
