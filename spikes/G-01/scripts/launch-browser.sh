#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Browser shell: build once, serve dist/ on 127.0.0.1:${PORT:-5173}. Open the printed URL in any browser.
source "$(dirname "$0")/common.sh"
build_once
exec node scripts/serve.mjs dist "${PORT:-5173}"
