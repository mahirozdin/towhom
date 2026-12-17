# G-09 store review and signing dry run

> Last updated: 2026-12-13 — P16.09
> Source: [ADR-0001](../adr/0001-single-client-codebase.md) (related gate G-09), [ADR-0018](../adr/0018-ci-self-hosted-manual-local-merge-gate.md), [distribution](../self-hosting/distribution.md), [privacy and compliance](../security/privacy-compliance.md#provider-and-platform-compliance), blueprint §15.4, §19.1, TODO P3.03 · Owner of: the store-policy checklist for the packaged surfaces, the local signing scripts (unsigned mode, never CI) and the G-09 dry-run evidence; real signed builds are P3.04

**Question (G-09):** are Capacitor apps acceptable to the stores, and do signing/notarization pipelines exist for
the five packaged targets (macOS, Windows, Linux, iOS, Android)? Fallback (blueprint §19.1): additional
native-capability integration via existing plugins. This task is the dry run: checklist, scripts and their
machine checks. Signed builds and a real store review need the accounts M07–M09 (P3.04).

## Signing scripts

Spike: [spikes/G-09](../../spikes/G-09/README.md). `node spikes/G-09/scripts/sign.mjs <target|all>
[--mode unsigned|signed] [--dry-run]` turns the G-01 client build into a packaged artifact plus `SHA256SUMS`.

| Target | Host | Unsigned (default) | Signed adds | Credentials (signed only) |
|---|---|---|---|---|
| macOS | Mac mini | electron-builder dmg + zip, universal, `mac.identity=null` | Developer ID signature with hardened runtime, `notarytool submit --wait`, `stapler staple`, `codesign --verify`, `spctl --assess` | `TOWHOM_MAC_CERT_P12`, `TOWHOM_MAC_CERT_PASSWORD`, `TOWHOM_ASC_KEY_P8`, `TOWHOM_ASC_KEY_ID`, `TOWHOM_ASC_ISSUER_ID` |
| Windows | Windows | electron-builder NSIS x64 | Authenticode via electron-builder, `signtool verify /pa` | `TOWHOM_WIN_CERT_PFX`, `TOWHOM_WIN_CERT_PASSWORD` |
| Linux | Linux | electron-builder AppImage + deb | `gpg --detach-sign` of `SHA256SUMS` and its verification | `TOWHOM_GPG_KEY_ID` |
| iOS | Mac mini | `cap sync ios`, `xcodebuild archive` with `CODE_SIGNING_ALLOWED=NO`, zipped archive | archive with automatic signing (App Store Connect API key), `-exportArchive` (method app-store-connect), `codesign --verify` | `TOWHOM_ASC_KEY_P8`, `TOWHOM_ASC_KEY_ID`, `TOWHOM_ASC_ISSUER_ID`, `TOWHOM_APPLE_TEAM_ID` |
| Android | Linux or Mac | `cap sync android`, `:app:bundleRelease`, unsigned AAB | `jarsigner` (passwords via `-storepass:env`/`-keypass:env`), `jarsigner -verify -strict` | `TOWHOM_ANDROID_KEYSTORE`, `TOWHOM_ANDROID_KS_PASSWORD`, `TOWHOM_ANDROID_KEY_ALIAS`, `TOWHOM_ANDROID_KEY_PASSWORD` |

Rules the scripts enforce:

- **Never CI (I-18):** any CI marker (`CI`, `GITHUB_ACTIONS`, `RUNNER_NAME`, `GITLAB_CI`, `BUILDKITE`,
  `JENKINS_URL`, `TF_BUILD`; `false`/`0`/empty do not count) refuses every mode, dry run included (exit 3).
- **Unsigned mode** has no signing step and reads no credential; it is the default.
- **Signed mode** needs every variable of its target (exit 4 names the missing ones); key files must be absolute
  paths that resolve outside the repository (symlinks followed). Passwords stay in the environment: plans and
  dry-run output show `$NAME`, never a value.
- **Host:** Apple targets run only on macOS, Windows only on Windows; a wrong host stops before any step (exit 5).
- **Store-review preflight** (below) blocks a signed build when it finds a blocker (exit 6).
- Every run ends with a `sha256sum`-compatible `SHA256SUMS` (release contents: hashes).

## Machine evidence (P3.03)

`npm --prefix spikes/G-09 test` (= K1), 2026-12-09, Ubuntu dev machine, Node 22.22.1: **38/38 pass** — plans for
all five targets in both modes, CI refusal, missing/relative/in-repo/symlinked credentials, host rules, no secret
in a plan or on the CLI output, preflight rules, SHA-256 vectors and tamper detection.

`node spikes/G-09/scripts/sign.mjs all --dry-run` on the G-01 app: five unsigned plans; preflight **1 blocker**
(`webContentsDebuggingEnabled: true`, the spike's debug configuration) and one warning (placeholder app id);
Electron hardening passes. The shipping shell's config (`apps/shell-capacitor`) clears it: 0 blockers, 0 warnings (P16.09).
A debuggable WebView is checked at the top level and per platform (`android`, `ios`). Release logging is judged on
the effective value per platform (the platform `loggingBehavior` overrides the top-level one, default `"debug"`):
`"production"` logs in release builds and is the `cap-debug-logging` blocker; `"debug"` logs only in debuggable
builds and `"none"` never, so neither blocks a signed build (P3.09, P3 review r1). The shipping shell still requires
`"none"` through its own policy check (`apps/shell-capacitor/src/policy.cjs`).

**NOT RUN:** executing a package step. The G-01 spike does not depend on electron-builder and has no generated
`ios/`/`android/` release projects; the first real runs are P3.04 on the Mac mini and the Windows machine with M07–M09.

## Store policy checklist

Each line is checked against the store's current text at submission (P16.09, P18.03); guideline numbers are
pointers, not quotations. Nothing here is a compliance claim.

| # | Store | Item | ToWhom answer / where it is handled | Status |
|---|---|---|---|---|
| S-01 | App Store | Minimum functionality for web-view apps (guideline 4.2): more than a repackaged website | Native capabilities through maintained plugins: push wake-ups (G-07), Keychain secrets, share sheet, notifications, offline store (G-02); fallback = more plugin capability (G-09) | Open, P3.04 review |
| S-02 | App Store / Play | App code ships in the binary; no downloaded executable code (App Store 2.5.2) | Bundle in the binary, no `server.url`; preflight `cap-remote-code`, `el-remote-code` | Enforced by preflight |
| S-03 | both | No debuggable WebView, no debug logging in release | Preflight `cap-webview-debuggable`, `cap-debug-logging` (release logging = effective `loggingBehavior: "production"`) | Shipping shell config: no blocker (P16.09, `apps/shell-capacitor/tests/release.test.cjs`); the G-01 spike stays debuggable |
| S-04 | both | In-app account deletion (App Store 5.1.1(v); Play account-deletion requirement incl. a web link) | Account deletion flow (Settings → Your data, `DELETE /v1/me`), public web link `/delete-account`, [retention and deletion](../adr/0015-retention-deletion-backup-region.md) | Delivered (P16.13, `apps/client/tests/store-account-deletion.test.tsx`); Play URL entered at submission (M03, M19) |
| S-05 | App Store | App privacy details and privacy manifest (`PrivacyInfo.xcprivacy`, required-reason APIs) | `apps/shell-capacitor/src/privacy.cjs` → `PrivacyInfo.xcprivacy` ([mobile store builds](../self-hosting/distribution.md#mobile-store-builds)); I-06, I-15 | Draft generated (P16.09); filed at submission (P18.03) |
| S-06 | Play | Data safety form | Same inventory → `dataSafety()`; telemetry opt-in (I-15) | Draft generated (P16.09); deletion answer yes (P16.13) |
| S-07 | both | Digital purchases inside the app use the store's billing where the store requires it (App Store 3.1.1; Play Payments policy) | [ADR-0012](../adr/0012-billing-credits-entitlements.md): StoreKit / Play Billing evaluated | P15.05 (M07, M08, M10) |
| S-08 | App Store | Sign in with Apple only if third-party social login is offered (4.8) | ToWhom account sign-in only; no social login in MVP | No action unless social login is added |
| S-09 | both | Reviewer access: a working test account and test mailbox, notes on the backend requirement (I-12) | Demo ToWhom account + throwaway IMAP mailbox in review notes | P18.03 |
| S-10 | App Store | Export compliance (`ITSAppUsesNonExemptEncryption`) | Only standard HTTPS/TLS and OS crypto; the answer is filed per release | P18.03 |
| S-11 | Play | Target API level, AAB, Play App Signing | AAB from these scripts; upload key ≠ app signing key | P3.04 (M08) |
| S-12 | Play | Permissions: only what a feature uses (no SMS, call log, all-files access) | Allowlist in `src/privacy.cjs`, checked on the app and merged manifests | Enforced (P16.09) |
| S-13 | macOS | Developer ID + hardened runtime + notarization, stapled | Signed mode, entitlements = JIT only | P3.04 (M07) |
| S-14 | Windows | Authenticode signature; reputation builds over time | Signed mode; if the M09 certificate key lives on a token or cloud HSM, the sign step changes from a PFX to that signer | P3.04 (M09) |
| S-15 | Linux | Signed checksums | `SHA256SUMS.asc` | Signed mode (key: owner) |
| S-16 | App Store / Play | AGPL-3.0 binaries through store terms | BUBIAPPS is the copyright holder of the official binaries; external contributions wait for the CLA decision ([ADR-0014](../adr/0014-license-cla-dependency-policy.md), I-13) | Owner, with G-10 |

## Verdict (2026-12-09)

**Dry run: pass.** Local signing scripts exist for all five packaged targets with an unsigned mode, refuse CI, keep
signing material out of the repository and out of the output, and the store checklist is mapped to owning tasks.
**Open:** signed builds and a real store review — P3.04 (M07, M08, M09); the G-09 verdict goes to ADR-0001 there.
