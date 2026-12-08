#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# G-05 acceptance test (K1: npm run verify:task -- spikes/G-05): checks the pinned Rust toolchain, runs the
# crate license audit (scripts/crate_audit.py over audit/Cargo.toml), brings Stalwart up when it is not already
# running (and takes it down again afterwards), then runs cargo test (login, IMAP probes, SMTP submission, JMAP
# probes, idle connection scale).
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$HERE"
# Optional local overrides (copy .env.example to .env); compose reads the same file.
if [ -f .env ]; then set -a; . ./.env; set +a; fi

# rustup is installed user-level with --no-modify-path; make its shims visible to this script.
[ -d "$HOME/.cargo/bin" ] && PATH="$HOME/.cargo/bin:$PATH"
command -v rustup >/dev/null || { echo "test.sh: rustup is not installed (docs/development/setup.md)" >&2; exit 1; }
want=$(sed -n 's/^channel *= *"\(.*\)"/\1/p' rust-toolchain.toml)
have=$(rustc --version | awk '{print $2}')
[ "$have" = "$want" ] || { echo "test.sh: rustc $have, pinned $want (rust-toolchain.toml)" >&2; exit 1; }

python3 scripts/crate_audit.py

started=0
if [ "$(bash scripts/stalwart.sh status)" != running ]; then started=1; fi
# An if, not `[ … ] &&`: a false test as the last command of the EXIT trap would become the script status.
cleanup() { if [ "$started" = 1 ]; then bash scripts/stalwart.sh down >/dev/null; fi; }
trap cleanup EXIT
bash scripts/stalwart.sh up

cargo test --locked --quiet
