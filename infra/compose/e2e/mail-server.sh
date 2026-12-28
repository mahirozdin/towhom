# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
# infra/compose/e2e/mail-server.sh — sourced, not run: what the self-host e2e (run.sh) and the local part of the live
# acceptance (infra/compose/live/live.sh --local) both need around compose.e2e.yaml: throwaway certificates and a
# provisioned Stalwart (P16.04; one file since P23.05).

E2E_SCRIPTS=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

# DIR CA_NAME [NAME SAN]… — a test CA (its key is thrown away) and one EC P-256 leaf per pair: ca.pem, NAME.key and
# NAME.pem (with the chain), valid for CERTIFICATE_DAYS (2). The containers' own users read them. The work is done in a subshell.
test_certificates() (
  mkdir -p "$1" && cd "$1" || exit 1
  ca=$2
  shift 2
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days "${CERTIFICATE_DAYS:-2}" -subj "/CN=$ca" \
    -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' -keyout ca.key -out ca.pem ||
    exit 1
  while [ $# -ge 2 ]; do
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$1" -keyout "$1.key" -out "$1.csr" &&
      printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=%s\n' "$2" >"$1.ext" &&
      openssl x509 -req -in "$1.csr" -CA ca.pem -CAkey ca.key -CAcreateserial -days "${CERTIFICATE_DAYS:-2}" -extfile "$1.ext" -out "$1.crt" &&
      cat "$1.crt" ca.pem >"$1.pem" || exit 1
    shift 2
  done
  rm -f ca.key ./*.csr ./*.ext ./*.srl ./*.crt && chmod 0644 ./* && chmod 0755 .
)

# The functions below need the caller's dc() (docker compose of its stack), STALWART_ADMIN and E2E_MAIL_PASSWORD.
mail_port() { dc port stalwart "$1" | sed -n 's/^127\.0\.0\.1://p' | head -n 1; }
mail_admin() { echo "http://127.0.0.1:$(mail_port 8080)"; }
provision() { python3 -I "$E2E_SCRIPTS/provision.py" "$@"; }

# CERT_DIR — leaves bootstrap mode, then certificate and users; each is applied by a restart, which may change the published
# ports. When it fails, `provision_step` says where.
# shellcheck disable=SC2034 # for the caller
provision_mail_server() {
  provision_step='stalwart admin' && provision wait "$(mail_admin)" &&
    provision_step='stalwart bootstrap' && provision bootstrap "$(mail_admin)" &&
    provision_step='stalwart restart' && dc restart stalwart && provision wait "$(mail_admin)" &&
    provision_step='stalwart accounts' && provision accounts "$(mail_admin)" "$1/mail.pem" "$1/mail.key" &&
    provision_step='stalwart restart' && dc restart stalwart && provision wait "$(mail_admin)"
}
