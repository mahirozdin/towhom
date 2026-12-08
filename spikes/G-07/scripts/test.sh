#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# G-07 acceptance test (K1: npm run verify:task -- spikes/G-07): checks the pinned Rust toolchain, then runs
# cargo test — the RFC 8291 vector and VAPID rules (offline), the loopback mock push service, and the live
# round trips through headless Chromium (FCM Web Push) and Firefox (Mozilla autopush), which need both browsers
# and Internet access (docs/benchmarks/g07-push.md).
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$HERE"

# rustup is installed user-level with --no-modify-path; make its shims visible to this script.
[ -d "$HOME/.cargo/bin" ] && PATH="$HOME/.cargo/bin:$PATH"
command -v rustup >/dev/null || { echo "test.sh: rustup is not installed (docs/development/setup.md)" >&2; exit 1; }
want=$(sed -n 's/^channel *= *"\(.*\)"/\1/p' rust-toolchain.toml)
have=$(rustc --version | awk '{print $2}')
[ "$have" = "$want" ] || { echo "test.sh: rustc $have, pinned $want (rust-toolchain.toml)" >&2; exit 1; }

cargo test --locked --quiet -- --nocapture 2>&1 | grep -v '^$'
exit "${PIPESTATUS[0]}"
