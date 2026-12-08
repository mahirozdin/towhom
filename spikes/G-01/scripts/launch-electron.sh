#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Electron shell: build once, open the same dist/ through app:// in a hardened window.
source "$(dirname "$0")/common.sh"
build_once
exec npx electron . "$@"   # add --no-sandbox only on hosts without user-namespace sandbox support
