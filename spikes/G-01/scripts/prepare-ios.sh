#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# G-01/G-02 Apple run kit, step 1 (any host with Node >= 24, Linux included): build once and generate the
# Capacitor iOS project with the unmodified dist/ in ios/App/App/public. ios/ is generated, gitignored and
# never committed (I-01). Copy the spike folder (without node_modules) to the Mac, then run run-ios.sh there.
source "$(dirname "$0")/common.sh"
build_once
[ -d ios ] || npx cap add ios >/dev/null || die "cap add ios failed"
npx cap sync ios >/dev/null || die "cap sync ios failed"
bundle=$(ls ios/App/App/public/assets/*.js | head -1)
echo "IOS_PROJECT ios/App/App.xcodeproj"
echo "BUILD_ID $(grep -o -m1 -E '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' "$bundle")"
echo "BUNDLE_SHA256 $(sha256sum "$bundle" 2>/dev/null | cut -d' ' -f1 || shasum -a 256 "$bundle" | cut -d' ' -f1)"
