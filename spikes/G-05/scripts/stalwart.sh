#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# G-05 Stalwart lifecycle: up (start + provision, idempotent) · down (stop, remove container and data) · status.
# Provisioning goes through Stalwart's own JMAP registry API (v1.x has no config file to template):
#   1. bootstrap mode → x:Bootstrap/set (domain towhom.test, no ACME, no DKIM, stdout tracer) → restart
#   2. spike account alice@towhom.test + plain IMAP listener on 143 (loopback-mapped) + plain-text auth → restart
#   3. plain SMTP submission listener on 587 (loopback-mapped) + AUTH PLAIN/LOGIN off port 25 without TLS → restart
#   4. disable the default per-sender-to-recipient message throttle (every probe mails the one spike account) → restart
#   5. raise the per-account IMAP connection/request and HTTP request-rate limits for the connection-scale probe → restart
# Everything is synthetic and local (I-15); the recovery admin comes from compose.yaml.
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$HERE"
# Optional local overrides (copy .env.example to .env); compose reads the same file.
if [ -f .env ]; then set -a; . ./.env; set +a; fi

HTTP_PORT=${G05_HTTP_PORT:-38080}
IMAP_PORT=${G05_IMAP_PORT:-31143}
SMTP_PORT=${G05_SMTP_PORT:-31587}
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

wait_greeting() {  # $1 = port, $2 = expected greeting prefix, $3 = protocol name
  for _ in $(seq 1 60); do
    if exec 3<>"/dev/tcp/127.0.0.1/$1" 2>/dev/null; then
      local line=""
      IFS= read -r -t 5 line <&3 || true
      exec 3<&- 3>&-
      [[ $line == "$2"* ]] && return 0
    fi
    sleep 1
  done
  die "Stalwart $3 did not greet on 127.0.0.1:$1"
}

restart() { compose restart stalwart >/dev/null 2>&1 || die "docker compose restart failed"; wait_http; }

user_ok() {  # 429 = the account exists but used up its HTTP request rate (e.g. right after a scale run)
  local code
  code=$(curl -sS -o /dev/null -w '%{http_code}' -u "$USER_NAME@$DOMAIN:$USER_PASSWORD" "$BASE/jmap/session" 2>/dev/null) || true
  [ "$code" = 200 ] || [ "$code" = 429 ]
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

  # 3. Plain submission listener (587) and AUTH without TLS on every port but 25 (loopback-only spike).
  if ! python3 -c 'import json,sys; sys.exit(0 if any(l["name"]=="submission" for l in json.loads(sys.argv[1])["methodResponses"][0][1]["list"]) else 1)' \
      "$(jmap '[["x:NetworkListener/get",{"accountId":"x"},"0"]]')"; then
    expect_ok "$(jmap '[["x:NetworkListener/set",{"accountId":"x","create":{"l1":{"name":"submission","bind":{"[::]:587":true},"protocol":"smtp","useTls":false,"implicitTls":false}}},"0"],["x:MtaStageAuth/set",{"accountId":"x","update":{"singleton":{"saslMechanisms":{"match":{"0":{"if":"local_port != 25","then":"[plain, login]"}},"else":"false"}}}},"1"]]')"
    restart
  fi
  # 4. The default "sender address to recipient" throttle (25 messages/hour) would fail repeated test runs against
  #    a kept-running server, since every probe mails alice@towhom.test. Off for the spike; the per-IP connection
  #    throttle (5/s) stays on and the SMTP tests pace themselves under it.
  local rcpt_throttle
  rcpt_throttle=$(python3 -c '
import json, sys
r = json.loads(sys.argv[1])["methodResponses"][0][1]["list"]
print(" ".join(t["id"] for t in r if t.get("key", {}).get("rcpt") and t.get("enable")))
' "$(jmap '[["x:MtaInboundThrottle/get",{"accountId":"x"},"0"]]')")
  for id in $rcpt_throttle; do
    expect_ok "$(jmap "[[\"x:MtaInboundThrottle/set\",{\"accountId\":\"x\",\"update\":{\"$id\":{\"enable\":false}}},\"0\"]]")"
  done
  [ -n "$rcpt_throttle" ] && restart  # the registry change takes effect only after a restart
  # 5. The default per-account limits — IMAP 16 concurrent connections and 2000 requests/min, HTTP 1000
  #    authenticated requests/min (each EventSource open is one) — would cap the connection-scale probe
  #    (tests/connection_scale.rs holds hundreds of idle IDLE/EventSource connections for the one spike account).
  #    Raised for the spike only; the defaults are recorded in the G-05 results.
  if python3 -c '
import json, sys
r = json.loads(sys.argv[1])["methodResponses"]
i, h = r[0][1]["list"][0], r[1][1]["list"][0]
low = (i["maxConcurrentConnections"] < 4096 or (i.get("rateLimit") or {}).get("count", 0) < 1000000
       or (h.get("rateLimitAuthenticated") or {}).get("count", 0) < 1000000)
sys.exit(0 if low else 1)
' "$(jmap '[["x:Imap/get",{"accountId":"x","ids":["singleton"]},"0"],["x:Http/get",{"accountId":"x","ids":["singleton"]},"1"]]')"; then
    expect_ok "$(jmap '[["x:Imap/set",{"accountId":"x","update":{"singleton":{"maxConcurrentConnections":4096,"rateLimit":{"count":1000000,"period":60000}}}},"0"],["x:Http/set",{"accountId":"x","update":{"singleton":{"rateLimitAuthenticated":{"count":1000000,"period":60000}}}},"1"]]')"
    restart  # takes effect only after a restart
  fi
  wait_greeting "$IMAP_PORT" "* OK" IMAP
  wait_greeting "$SMTP_PORT" "220 " SMTP
  echo "stalwart: up (IMAP 127.0.0.1:$IMAP_PORT, SMTP 127.0.0.1:$SMTP_PORT, JMAP $BASE, user $USER_NAME@$DOMAIN)"
}

case "${1:-}" in
  up) up ;;
  down) compose down -v >/dev/null 2>&1 || true; echo "stalwart: down" ;;
  status) compose ps --status running --quiet | grep -q . && echo running || echo stopped ;;
  *) echo "usage: stalwart.sh up|down|status" >&2; exit 2 ;;
esac
