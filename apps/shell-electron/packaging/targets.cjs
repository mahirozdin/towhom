// SPDX-License-Identifier: AGPL-3.0-only
// The desktop release targets (blueprint §15.4, docs/self-hosting/distribution.md#desktop-targets) and the
// decisions behind them. One source for the staging script (stage.cjs), the updater's artifact kinds and the docs;
// tests/packaging.test.cjs keeps the three in step.
'use strict';

/**
 * One row per published artifact. `kind` is the updater's artifact kind (src/updater.cjs ARTIFACT_KINDS);
 * `update` is how an installation of that kind updates (src/updater.cjs installMode); `signing` names what the
 * artifact must be signed with and the manual task that provides it (TODO.md manual table).
 */
const TARGETS = Object.freeze([
  { platform: 'darwin', arch: 'arm64', kind: 'zip', package: 'dmg + zip', update: 'notify', signing: 'Developer ID + notarization (M07)' },
  { platform: 'darwin', arch: 'x64', kind: 'zip', package: 'dmg + zip', update: 'notify', signing: 'Developer ID + notarization (M07)' },
  { platform: 'win32', arch: 'x64', kind: 'nsis', package: 'NSIS installer', update: 'notify', signing: 'Authenticode certificate (M09)' },
  { platform: 'win32', arch: 'arm64', kind: 'nsis', package: 'NSIS installer', update: 'notify', signing: 'Authenticode certificate (M09)' },
  { platform: 'linux', arch: 'x64', kind: 'appimage', package: 'AppImage', update: 'self', signing: 'signed update manifest + SHA256SUMS' },
  { platform: 'linux', arch: 'arm64', kind: 'appimage', package: 'AppImage', update: 'self', signing: 'signed update manifest + SHA256SUMS' },
  { platform: 'linux', arch: 'x64', kind: 'deb', package: 'deb', update: 'notify', signing: 'signed update manifest + SHA256SUMS' },
  { platform: 'linux', arch: 'arm64', kind: 'deb', package: 'deb', update: 'notify', signing: 'signed update manifest + SHA256SUMS' },
]);

/** Decisions §15.4 left open, recorded where the targets live (rationale: distribution.md). */
const DECISIONS = Object.freeze({
  macosArch: 'separate-arm64-and-x64',
  flatpak: 'evaluated-not-shipped',
});

/** Platforms the staging script assembles an unpacked app for; a macOS bundle is built by the signing pipeline. */
const STAGE_PLATFORMS = Object.freeze({
  linux: { binary: 'electron', renameTo: 'towhom', resources: 'resources' },
  win32: { binary: 'electron.exe', renameTo: 'ToWhom.exe', resources: 'resources' },
});

module.exports = { TARGETS, DECISIONS, STAGE_PLATFORMS };
