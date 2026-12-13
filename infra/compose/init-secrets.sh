#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# infra/compose/init-secrets.sh [DIR] — creates the secret files of the production compose (P16.01) with fresh
# random values: there are no default passwords or keys anywhere. DIR defaults to infra/compose/secrets
# (TOWHOM_SECRETS_DIR in the compose). The directory is 0700; the files are 0644 because the containers
# (uid 999 PostgreSQL, uid 65532 ToWhom) read their bind mounts, and the 0700 directory keeps other host users out.
#
# Idempotent: an existing file is never overwritten (a new KEK or password would orphan the data). The database
# set (postgres_password + the three URLs) is created together or not at all.
#
#   postgres_password   the bootstrap owner's password (PostgreSQL image)
#   db_owner_url        towhom_owner — migrations only (towhom-migrate)
#   db_app_url          towhom_app_login — API and worker, member of towhom_app
#   db_vault_url        towhom_vault_login — credential vault, member of towhom_vault
#   kek, field_roots    vault key-encryption and field-encryption roots, `v1 = <64 hex>`
#   cursor_keys, stream_keys   signing keys, `1:<64 hex>`
# Back the directory up with the database: without kek/field_roots the stored credentials cannot be decrypted.
set -euo pipefail

dir=${1:-$(cd "$(dirname "$0")" && pwd)/secrets}
umask 077
mkdir -p "$dir"
chmod 0700 "$dir"

hex() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }

created=0
put() {  # put NAME CONTENT — write once, 0644
  local f="$dir/$1"
  [ -e "$f" ] && return 0
  printf '%s\n' "$2" >"$f.tmp"
  chmod 0644 "$f.tmp"
  mv "$f.tmp" "$f"
  echo "created $1"
  created=$((created + 1))
}

db_files=(postgres_password db_owner_url db_app_url db_vault_url)
present=0
for f in "${db_files[@]}"; do [ -e "$dir/$f" ] && present=$((present + 1)); done
if [ "$present" -ne 0 ] && [ "$present" -ne ${#db_files[@]} ]; then
  echo "init-secrets: $dir has only some of ${db_files[*]}; restore the missing ones from backup (refusing to mix)" >&2
  exit 1
fi
if [ "$present" -eq 0 ]; then
  owner=$(hex 24) app=$(hex 24) vault=$(hex 24)
  put postgres_password "$owner"
  put db_owner_url "postgres://towhom_owner:$owner@postgres:5432/towhom?sslmode=disable"
  put db_app_url "postgres://towhom_app_login:$app@postgres:5432/towhom?sslmode=disable"
  put db_vault_url "postgres://towhom_vault_login:$vault@postgres:5432/towhom?sslmode=disable"
fi
put kek "v1 = $(hex 32)"
put field_roots "v1 = $(hex 32)"
put cursor_keys "1:$(hex 32)"
put stream_keys "1:$(hex 32)"
echo "init-secrets: $created new file(s) in $dir"
