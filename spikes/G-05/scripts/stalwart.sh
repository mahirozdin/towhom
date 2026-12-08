#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# G-05 Stalwart lifecycle: up (start + provision, idempotent) · down (stop, remove container and data) · status.
# Provisioning goes through Stalwart's own JMAP registry API (v1.x has no config file to template):
#   1. bootstrap mode → x:Bootstrap/set (domain towhom.test, no ACME, no DKIM, stdout tracer) → restart
#   2. spike account alice@towhom.test + plain IMAP listener on 143 (loopback-mapped) + plain-text auth → restart
# Everything is synthetic and local (I-15); the recovery admin comes from compose.yaml.
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$HERE"
# Optional local overrides (copy .env.example to .env); compose reads the same file.
if [ -f .env ]; then set -a; . ./.env; set +a; fi

HTTP_PORT=${G05_HTTP_PORT:-38080}
IMAP_PORT=${G05_IMAP_PORT:-31143}
BASE="http://127.0.0.1:$HTTP_PORT"
ADMIN="admin:${G05_ADMIN_PASSWORD:-towhom-g05-spike-admin}"
USER_NAME=alice
DOMAIN=towhom.test
USER_PASSWORD=${G05_PASSWORD:-towhom-g05-spike-alice}

die() { echo "stalwart.sh: $*" >&2; exit 1; }
compose() { docker compose -f "$HERE/compose.yaml" "$@"; }

jmap() {  # $1 = methodCalls JSON → response JSON on stdout
  curl -fsS -u "$ADMIN" -H 'content-type: application/json' \
    -d "{\"using\":[\"urn:ietf:params:jmap:core\",\"urn:stalwart:jmap\"],\"methodCalls\":$1}" "$BASE/jmap/"
}

wait_http() {
  for _ in $(seq 1 60); do
    curl -fsS -o /dev/null -u "$ADMIN" "$BASE/jmap/session" 2>/dev/null && return 0
    sleep 1
  done
  compose logs --tail 30 >&2 || true
  die "Stalwart HTTP did not come up on $BASE"
}

wait_imap() {
  for _ in $(seq 1 60); do
    if exec 3<>"/dev/tcp/127.0.0.1/$IMAP_PORT" 2>/dev/null; then
      local line=""
      IFS= read -r -t 5 line <&3 || true
      exec 3<&- 3>&-
      [[ $line == "* OK"* ]] && return 0
    fi
    sleep 1
  done
  die "Stalwart IMAP did not greet on 127.0.0.1:$IMAP_PORT"
}

restart() { compose restart stalwart >/dev/null 2>&1 || die "docker compose restart failed"; wait_http; }

user_ok() {
  curl -fsS -o /dev/null -u "$USER_NAME@$DOMAIN:$USER_PASSWORD" "$BASE/jmap/session" 2>/dev/null
}

expect_ok() {  # $1 = response JSON; fails on notCreated/notUpdated/error
  python3 -c '
import json, sys
r = json.loads(sys.argv[1])
bad = [m for m in r["methodResponses"] if m[0] == "error" or m[1].get("notCreated") or m[1].get("notUpdated")]
if bad:
    sys.exit("JMAP registry call failed: " + json.dumps(bad))
' "$1"
}

up() {
  command -v docker >/dev/null || die "docker is not installed"
  compose up -d >/dev/null 2>&1 || { compose logs --tail 30 >&2; die "docker compose up failed"; }
  wait_http

  # 1. Bootstrap mode: x:Bootstrap/get lists the singleton only while setup is pending.
  local boot
  boot=$(jmap '[["x:Bootstrap/get",{"accountId":"x"},"0"]]')
  if python3 -c 'import json,sys; sys.exit(0 if json.loads(sys.argv[1])["methodResponses"][0][1]["list"] else 1)' "$boot"; then
    expect_ok "$(jmap "[[\"x:Bootstrap/set\",{\"accountId\":\"x\",\"update\":{\"singleton\":{\"defaultHostname\":\"mail.$DOMAIN\",\"defaultDomain\":\"$DOMAIN\",\"requestTlsCertificate\":false,\"generateDkimKeys\":false,\"tracer\":{\"@type\":\"Stdout\",\"level\":\"info\",\"enable\":true,\"ansi\":false,\"multiline\":false,\"lossy\":false,\"events\":{},\"eventsPolicy\":\"exclude\",\"buffered\":false}}}},\"0\"]]")"
    restart
  fi

  # 2. Spike account, plain IMAP listener and plain-text IMAP auth (loopback-only spike).
  if ! user_ok; then
    local domain_id
    domain_id=$(python3 -c '
import json, sys
r = json.loads(sys.argv[1])["methodResponses"][0][1]["list"]
print(next(d["id"] for d in r if d["name"] == sys.argv[2]))
' "$(jmap '[["x:Domain/get",{"accountId":"x"},"0"]]')" "$DOMAIN") || die "domain $DOMAIN not found"
    local listeners
    listeners=$(jmap '[["x:NetworkListener/get",{"accountId":"x"},"0"]]')
    local add_listener=1
    python3 -c 'import json,sys; sys.exit(0 if any(l["name"]=="imap" for l in json.loads(sys.argv[1])["methodResponses"][0][1]["list"]) else 1)' "$listeners" && add_listener=0
    local calls="[[\"x:Account/set\",{\"accountId\":\"x\",\"create\":{\"u1\":{\"@type\":\"User\",\"name\":\"$USER_NAME\",\"domainId\":\"$domain_id\",\"credentials\":{\"0\":{\"@type\":\"Password\",\"secret\":\"$USER_PASSWORD\"}},\"roles\":{\"@type\":\"User\"}}}},\"0\"],[\"x:Imap/set\",{\"accountId\":\"x\",\"update\":{\"singleton\":{\"allowPlainTextAuth\":true}}},\"1\"]"
    if [ "$add_listener" = 1 ]; then
      calls+=",[\"x:NetworkListener/set\",{\"accountId\":\"x\",\"create\":{\"l1\":{\"name\":\"imap\",\"bind\":{\"[::]:143\":true},\"protocol\":\"imap\",\"useTls\":false,\"implicitTls\":false}}},\"2\"]"
    fi
    expect_ok "$(jmap "$calls]")"
    restart
    user_ok || die "spike account cannot log in over JMAP after provisioning"
  fi
  wait_imap
  echo "stalwart: up (IMAP 127.0.0.1:$IMAP_PORT, JMAP $BASE, user $USER_NAME@$DOMAIN)"
}

case "${1:-}" in
  up) up ;;
  down) compose down -v >/dev/null 2>&1 || true; echo "stalwart: down" ;;
  status) compose ps --status running --quiet | grep -q . && echo running || echo stopped ;;
  *) echo "usage: stalwart.sh up|down|status" >&2; exit 2 ;;
esac
