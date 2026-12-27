#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# infra/compose/e2e/run.sh — fresh self-host e2e (P16.04; blueprint P6 exit gate "fresh self-host works with official
# apps"). Step 6 of verify:smoke (infra/smoke/run.sh); also runs alone:
#
#   bash infra/compose/e2e/run.sh                      # build the images, run, tear down, remove what it built
#   SELFHOST_SKIP_BUILD=1 bash infra/compose/e2e/run.sh  # reuse towhom-*:local (or TOWHOM_*_IMAGE)
#   SELFHOST_KEEP_IMAGES=1 …                           # keep the images it built
#   SELFHOST_ARTIFACTS=<dir> …                         # keep Playwright output and service logs of a failed run
#   SELFHOST_BUILT_MARK=<file> …                       # created once the images are built (verify:smoke waits for it)
#   SELFHOST_PROJECT=towhom-selfhost-e2e-<suffix> …    # another compose project name (default towhom-selfhost-e2e)
#   SELFHOST_LOCK_WAIT=<seconds> …                     # wait that long for a live run of the same project (default 0: refuse)
#
# The teardown is `down -v` (containers and volumes), so it only ever touches a project this run created (P16.23):
# SELFHOST_PROJECT must be the smoke's own name (towhom-selfhost-e2e or towhom-selfhost-e2e-<lowercase suffix>), and a
# project that already has containers, volumes or networks (a live deployment, a leftover, a concurrent run) is refused
# before anything starts and is never taken down. A run first reserves its project name (P16.29): an exclusive
# flock on /tmp/<project>.lock, held until the run exits (the kernel drops it even on a crash). A second run on the
# same name while the first is live — whose containers may not exist yet, so the probes cannot see it — is refused
# before any docker call, so its EXIT trap never takes the live run's containers and volumes down; with SELFHOST_LOCK_WAIT
# it first waits for the live run's end (P22 review r2) and reports that every minute (P22.24). The lock file stays in /tmp, empty: only a held flock reserves. The lock path is
# fixed machine-wide and not configurable (P16 review r1): neither $TMPDIR (verify sets a per-worktree one) nor any
# override decides it, because two runs that lock different files would both pass and one could take the other down.
#
# From before the build to the end of the teardown one idle container ($PROJECT-keepalive-<random>) stays open (P17.31): the host
# stops dockerd every 5 minutes while no container runs, and a running image build does not count as one.
#
# Flow: a throwaway test CA with leaf certificates for the identity provider (idp.towhom.test, localhost) and the mail server
# (mail.towhom.test) → fresh secrets (init-secrets.sh) → settings checked (check-config.py) → `compose up --wait` of
# compose.yaml + e2e/compose.e2e.yaml on free loopback ports and a free egress subnet → Stalwart provisioned
# (provision.py: certificate, users alice and bob, one seeded message) → the one-time admin bootstrap code read from
# the migrate log (P16.10) → Playwright (apps/client/playwright.selfhost.config.ts, e2e/selfhost.spec.ts): the official
# web client the api serves and the Electron shell sign in, connect Stalwart, read the seeded message and send one each
# → alice's password changes on the mail server: one refused login in its log, the new password entered in the app
# (P20.13) → both sent messages are found in alice's INBOX over IMAPS (provision.py find). Always `down -v` of its own project. Exit 0 = passed.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
COMPOSE_DIR=$(cd "$HERE/.." && pwd)
ROOT=$(cd "$COMPOSE_DIR/../.." && pwd)
CLIENT="$ROOT/apps/client"
PROJECT=${SELFHOST_PROJECT:-towhom-selfhost-e2e}
if ! [[ "$PROJECT" =~ ^towhom-selfhost-e2e(-[a-z0-9][a-z0-9_-]*)?$ ]]; then
  echo "FAIL selfhost-e2e — SELFHOST_PROJECT=$PROJECT is not the smoke's own project name" \
    "(towhom-selfhost-e2e or towhom-selfhost-e2e-<suffix>); refusing, its teardown would delete that project's volumes" >&2
  exit 2
fi
LOCK_DIR=/tmp
command -v flock >/dev/null 2>&1 ||
  { echo "FAIL selfhost-e2e — flock (util-linux) is required to reserve the compose project $PROJECT" >&2; exit 2; }
lock="$LOCK_DIR/$PROJECT.lock"
# Created world-readable so another user's run can open it read-only (flock works on any open descriptor).
[ -e "$lock" ] || (umask 022 && : >>"$lock") 2>/dev/null || true
exec {lock_fd}<"$lock" ||
  { echo "FAIL selfhost-e2e — cannot open the reservation $lock for compose project $PROJECT" >&2; exit 2; }
LOCK_WAIT=${SELFHOST_LOCK_WAIT:-0}
[[ "$LOCK_WAIT" =~ ^(0|[1-9][0-9]*)$ ]] || { echo "FAIL selfhost-e2e — SELFHOST_LOCK_WAIT=$LOCK_WAIT is not a number of seconds" >&2; exit 2; }
# One line a minute: the benches of verify:smoke give up when no lane's log grows for 1,000 s (e2e/bench-turn.ts), and a
# live run may hold the project longer than that (P22.24).
wait_for_lock() {
  local waited=0 turn
  while [ "$waited" -lt "$LOCK_WAIT" ]; do
    echo "selfhost-e2e: another run holds $PROJECT; waiting for its end (${waited} of at most ${LOCK_WAIT} s)"
    turn=$((LOCK_WAIT - waited < 60 ? LOCK_WAIT - waited : 60))
    flock -w "$turn" "$lock_fd" && return 0
    waited=$((waited + turn))
  done
  return 1
}
if ! flock -n "$lock_fd" && ! wait_for_lock; then
  echo "FAIL selfhost-e2e — compose project $PROJECT is in use by another run (reservation $lock is held);" \
    "refusing to run and tear it down. Wait for it, or use SELFHOST_PROJECT=towhom-selfhost-e2e-<suffix>" >&2
  exit 2
fi
for kind in ps volume network; do
  case $kind in ps) probe=(ps -aq) ;; *) probe=("$kind" ls -q) ;; esac
  found=$(docker "${probe[@]}" --filter "label=com.docker.compose.project=$PROJECT") ||
    { echo "FAIL selfhost-e2e — could not list Docker ${kind/ps/container}s (is Docker running?)" >&2; exit 2; }
  if [ -n "$found" ]; then
    echo "FAIL selfhost-e2e — compose project $PROJECT already exists (${kind/ps/container}s found); refusing to run" \
      "and tear it down. If it is a leftover of an earlier run: docker compose -p $PROJECT down -v" >&2
    exit 2
  fi
done
scratch=$(mktemp -d "${TMPDIR:-/tmp}/towhom-selfhost.XXXXXX")
export TOWHOM_SECRETS_DIR="$scratch/secrets"
export TOWHOM_E2E_DIR="$scratch/pki"
export TOWHOM_DOMAIN=localhost
export TOWHOM_BIND_ADDRESS=127.0.0.1
# the desktop app's origin on the CORS allowlist, as an operator sets it in the env file (checked below)
export TOWHOM_CORS_ORIGINS=app://towhom
export TOWHOM_BACKEND_IMAGE=${TOWHOM_BACKEND_IMAGE:-towhom-backend:local}
export TOWHOM_PROXY_IMAGE=${TOWHOM_PROXY_IMAGE:-towhom-proxy:local}
export TOWHOM_DECISION_MODEL_IMAGE=${TOWHOM_DECISION_MODEL_IMAGE:-towhom-decision-model:local}
free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'; }
TOWHOM_HTTP_PORT=$(free_port)
TOWHOM_HTTPS_PORT=$(free_port)
TOWHOM_E2E_IDP_PORT=$(free_port)
export TOWHOM_HTTP_PORT TOWHOM_HTTPS_PORT TOWHOM_E2E_IDP_PORT
rand() { python3 -c 'import secrets; print(secrets.token_hex(16))'; }
export TOWHOM_E2E_STALWART_ADMIN="admin:$(rand)"
export STALWART_ADMIN=$TOWHOM_E2E_STALWART_ADMIN
export E2E_MAIL_PASSWORD="e2e-$(rand)"
new_mail_password="e2e-$(rand)"
# A /24 in 10.231.0.0/16 no Docker network or host route uses.
TOWHOM_E2E_EGRESS_SUBNET=$(python3 - <<'PY'
import ipaddress, json, subprocess
used = []
for net in subprocess.run(['docker', 'network', 'ls', '-q'], capture_output=True, text=True).stdout.split():
    info = json.loads(subprocess.run(['docker', 'network', 'inspect', net], capture_output=True, text=True).stdout or '[]')
    for n in info:
        for c in (n.get('IPAM') or {}).get('Config') or []:
            if c.get('Subnet'):
                used.append(ipaddress.ip_network(c['Subnet'], strict=False))
routes = subprocess.run(['ip', '-4', 'route'], capture_output=True, text=True).stdout.split('\n')
for line in routes:
    head = line.split(' ')[0]
    if '/' in head:
        used.append(ipaddress.ip_network(head, strict=False))
for i in range(1, 255):
    cand = ipaddress.ip_network(f'10.231.{i}.0/24')
    if not any(cand.overlaps(u) for u in used):
        print(cand)
        break
else:
    raise SystemExit('no free subnet in 10.231.0.0/16')
PY
)
export TOWHOM_E2E_EGRESS_SUBNET
dc() { docker compose -p "$PROJECT" -f "$COMPOSE_DIR/compose.yaml" -f "$HERE/compose.e2e.yaml" "$@"; }

# Nothing shows whose a container of a known name is, and the reservation above binds only runs of this script. So the
# name is this run's own, and drop_keepalive never removes another job's container or a killed run's (that one ends by itself).
KEEPALIVE="$PROJECT-keepalive-$(rand)"
# the identity provider's image, which the stack needs anyway
KEEPALIVE_IMAGE=$(sed -n 's/^ *image: \(node:[^ ]*@sha256:[0-9a-f]*\) *$/\1/p' "$HERE/compose.e2e.yaml")
drop_keepalive() { docker rm -f "$KEEPALIVE" >/dev/null 2>&1 || true; }
start_keepalive() {  # tried three times: dockerd may be stopping right now; its socket starts it again
  for _ in 1 2 3; do
    drop_keepalive  # what a failed try of this run left behind
    # ends by itself after 2 hours, so a killed run does not keep dockerd up for good
    docker run -d --rm --init --name "$KEEPALIVE" --label t3.project=towhom --network none --entrypoint "" \
      "$KEEPALIVE_IMAGE" sleep 7200 >>"$scratch/keepalive.log" 2>&1 && return 0
    sleep 2
  done
  return 1
}
built=0
cleanup() {
  dc down -v --remove-orphans >/dev/null 2>&1 || true
  if [ "$built" = 1 ] && [ "${SELFHOST_KEEP_IMAGES:-0}" != 1 ]; then
    docker image rm "$TOWHOM_BACKEND_IMAGE" "$TOWHOM_PROXY_IMAGE" "$TOWHOM_DECISION_MODEL_IMAGE" >/dev/null 2>&1 || true
  fi
  drop_keepalive  # last: the teardown needs dockerd too
  rm -rf "$scratch"
}
trap cleanup EXIT

fail() {
  echo "FAIL selfhost-e2e — $1"
  [ -n "${2:-}" ] && [ -f "$2" ] && { echo "── log (last 60 lines) ──"; tail -n 60 "$2"; }
  dc ps -a || true
  dc logs --no-color --tail 40 api worker idp stalwart || true
  # SELFHOST_ARTIFACTS=<dir>: keep the Playwright output and the full service logs of a failed run
  if [ -n "${SELFHOST_ARTIFACTS:-}" ]; then
    mkdir -p "$SELFHOST_ARTIFACTS"
    cp -r "$scratch/pw" "$scratch"/*.log "$SELFHOST_ARTIFACTS/" 2>/dev/null || true
    dc logs --no-color >"$SELFHOST_ARTIFACTS/compose.log" 2>&1 || true
  fi
  exit 1
}
step() { echo "selfhost-e2e: $1"; }
start_keepalive || fail "could not start the keepalive container" "$scratch/keepalive.log"

# 1. test CA and leaf certificates (EC P-256), the CA alone is what api and worker are told to trust
step "test CA and certificates"
mkdir -p "$TOWHOM_E2E_DIR"
(
  cd "$TOWHOM_E2E_DIR"
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj '/CN=ToWhom self-host e2e test CA' \
    -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' -keyout ca.key -out ca.pem
  leaf() {  # NAME SAN
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$1" -keyout "$1.key" -out "$1.csr"
    printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=%s\n' "$2" >"$1.ext"
    openssl x509 -req -in "$1.csr" -CA ca.pem -CAkey ca.key -CAcreateserial -days 2 -extfile "$1.ext" -out "$1.crt"
    cat "$1.crt" ca.pem >"$1.pem"
  }
  leaf idp 'DNS:idp.towhom.test,DNS:localhost'
  leaf mail 'DNS:mail.towhom.test'
  rm -f ca.key ./*.csr ./*.ext
  chmod 0644 ./*
) >"$scratch/pki.log" 2>&1 || fail "openssl" "$scratch/pki.log"
chmod 0755 "$TOWHOM_E2E_DIR"

bash "$COMPOSE_DIR/init-secrets.sh" "$TOWHOM_SECRETS_DIR" >/dev/null
env -u TOWHOM_E2E_DIR -u TOWHOM_E2E_EGRESS_SUBNET -u TOWHOM_E2E_IDP_PORT -u TOWHOM_E2E_STALWART_ADMIN \
  python3 "$COMPOSE_DIR/check-config.py" >"$scratch/check-config.log" 2>&1 ||
  fail "the settings fail config.schema.json (check-config.py)" "$scratch/check-config.log"
dc config -q || fail "compose config is invalid"
if [ "${SELFHOST_SKIP_BUILD:-0}" != 1 ]; then
  step "building images (first build is slow: Rust release build, client bundle, model download)"
  built=1
  dc build >"$scratch/build.log" 2>&1 || fail "docker compose build" "$scratch/build.log"
fi
if [ -n "${SELFHOST_BUILT_MARK:-}" ]; then touch "$SELFHOST_BUILT_MARK"; fi

# 2. fresh stack
step "starting the stack on https://localhost:$TOWHOM_HTTPS_PORT (egress $TOWHOM_E2E_EGRESS_SUBNET)"
dc up -d --wait --wait-timeout "${SELFHOST_WAIT_S:-300}" >"$scratch/up.log" 2>&1 || fail "compose up --wait" "$scratch/up.log"
code=$(dc logs --no-color migrate | grep -o 'TOWHOM_BOOTSTRAP_CODE=twb_[A-Za-z0-9_-]*' | head -n 1 | cut -d= -f2)
[ -n "$code" ] || fail "migrate printed no admin bootstrap code"

# 3. mail server: leave bootstrap mode, certificate + users, one message
host_port() { dc port stalwart "$1" | sed -n 's/^127\.0\.0\.1://p' | head -n 1; }
admin() { echo "http://127.0.0.1:$(host_port 8080)"; }
provision() { python3 -I "$HERE/provision.py" "$@" >>"$scratch/provision.log" 2>&1; }
step "provisioning Stalwart (mail.towhom.test)"
provision wait "$(admin)" || fail "stalwart admin" "$scratch/provision.log"
provision bootstrap "$(admin)" || fail "stalwart bootstrap" "$scratch/provision.log"
dc restart stalwart >/dev/null 2>&1
provision wait "$(admin)" || fail "stalwart restart" "$scratch/provision.log"
provision accounts "$(admin)" "$TOWHOM_E2E_DIR/mail.pem" "$TOWHOM_E2E_DIR/mail.key" || fail "stalwart accounts" "$scratch/provision.log"
dc restart stalwart >/dev/null 2>&1
provision wait "$(admin)" || fail "stalwart restart" "$scratch/provision.log"
token="e2e-$(rand | cut -c1-12)"
seed_subject="Kendi sunucumuz hazır $token"
provision seed "$(host_port 993)" "$TOWHOM_E2E_DIR/ca.pem" "$seed_subject" "$token" || fail "seeding a message" "$scratch/provision.log"

# 4. the official apps
step "Playwright: web client + Electron shell sign in, connect, read, send; a refused password is replaced"
(cd "$CLIENT" && SELFHOST_URL="https://localhost:$TOWHOM_HTTPS_PORT" SELFHOST_BOOTSTRAP_CODE="$code" \
  SELFHOST_MAIL_USER=alice@towhom.test SELFHOST_MAIL_PASSWORD="$E2E_MAIL_PASSWORD" SELFHOST_SEED_SUBJECT="$seed_subject" \
  SELFHOST_MAIL_NEW_PASSWORD="$new_mail_password" SELFHOST_MAIL_CONTAINER="$(dc ps -q stalwart)" \
  SELFHOST_MAIL_NETWORK="${PROJECT}_egress" SELFHOST_MAIL_CA="$TOWHOM_E2E_DIR/ca.pem" \
  SELFHOST_SEED_TOKEN="$token" SELFHOST_OUTPUT_DIR="$scratch/pw" \
  node_modules/.bin/playwright test -c playwright.selfhost.config.ts) >"$scratch/playwright.log" 2>&1 || {
  # the whole log, not its end: verify:smoke picks every failed test's error block out of this output (P17.30)
  cat "$scratch/playwright.log"
  fail "Playwright: the self-host e2e failed"
}
grep -E '^selfhost ' "$scratch/playwright.log" || true

# 5. both sends reached the mailbox over SMTP submission (checked over IMAPS, outside the apps); the password is the new one by now
export E2E_MAIL_PASSWORD=$new_mail_password
for surface in web electron; do
  provision find "$(host_port 993)" "$TOWHOM_E2E_DIR/ca.pem" "Self-host $surface $token" ||
    fail "the message sent from $surface is not in alice's INBOX" "$scratch/provision.log"
done
step "PASS (fresh stack; web + Electron signed in with the bootstrap code, connected Stalwart, read and sent; the changed password was refused once and replaced)"
