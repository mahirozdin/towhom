# shell-capacitor — ToWhom mobile shell

> Last updated: 2026-12-19 — P16.21, P16.09
> Source: [ADR-0001](../../docs/adr/0001-single-client-codebase.md), [ADR-0002](../../docs/adr/0002-local-store.md), [ADR-0013](../../docs/adr/0013-self-hosted-push-relay-custom-server.md), [shell rules](../../.claude/rules/shells.md) · Owner of: the Capacitor shell's files, hardening and plugin policy, and how to generate, build and test it

The iOS and Android surfaces package the **one client build** of [`apps/client`](../client/README.md) (I-01). This
package holds configuration, packaging scripts and plugin wiring only — no UI, no feature code, no native source
(`invariants:check` INV-LANG, INV-SHELL). The client side is `apps/client/src/platform/capacitor.ts`; what the rules
are and why: [client architecture → client rules](../../docs/architecture/client.md#client-rules).

| File | Role |
|---|---|
| `capacitor.config.json` | Bundled app (`webDir` = `../client/dist`, no `server.url`), navigation locked (`allowNavigation: []`: Capacitor opens every other URL outside the app), no cleartext or mixed content, no release web debugging, `CapacitorHttp`/`CapacitorCookies` off, logging off. Bundle ID `app.towhom.client` (registration: M07/M08). |
| `src/policy.cjs` | The config rules, the plugin allowlist and the mobile client build check as pure functions (`checkConfig`, `checkPackage`, `checkClientBuild`). |
| `src/nativePatch.cjs` | Idempotent configuration patches of the generated projects: `towhom://auth/callback` deep link (Android intent filter, iOS URL scheme), Android `allowBackup`/`usesCleartextTraffic` false, `PrivacyInfo.xcprivacy` in the iOS App target, Gradle 9.8.2 `-bin`, `local.properties`. |
| `src/privacy.cjs` | Store privacy declarations from one data inventory: the iOS `PrivacyInfo.xcprivacy`, the Play data safety answers, the Android permission allowlist (P16.09). |
| `scripts/native.cjs` | Mobile client build (`TOWHOM_SURFACE=mobile`: page CSP written by the `/csp-boot.js` boot script, which admits the user's server origin, P16.21) → build + policy check → `cap add` (if missing) → `cap sync` → patches + privacy manifest → permission check → optional `assembleDebug` (+ merged-manifest permission check). |
| `tests/*.test.cjs` | Policy (every rule proven red), patches against the real Capacitor 9 templates, client ↔ plugin name match, pins and licenses, nothing native committed. |

Plugins (only these, exact pins): `@capacitor/app` (sign-in redirect), `@capacitor/browser` (sign-in and web links in
SFSafariViewController / Custom Tabs), `@capacitor/push-notifications` (APNs/FCM wake-up hint) — official;
`capacitor-secure-storage-plugin` (iOS Keychain `AfterFirstUnlock` / Android Keystore) — community.

## Generate, build and test

```bash
pnpm --filter shell-capacitor run build:android   # client build + android/ + debug APK (JDK ~/Android/jdk, SDK ~/Android/Sdk)
pnpm --filter shell-capacitor run native:ios      # client build + ios/ (any host; build and sign on the Mac, MV-01)
pnpm --filter shell-capacitor test                # K1: npm run verify:task -- apps/shell-capacitor/<file>
pnpm --filter shell-capacitor run package:android  # store build via the G-09 scripts: AAB + APK in release/android ([-- --mode signed])
pnpm --filter shell-capacitor run package:ios      # on the Mac: iOS archive in release/ios
```

`android/` and `ios/` are generated and gitignored (never committed). A mobile client build must target the backend
explicitly (`VITE_TOWHOM_BACKEND`, `TOWHOM_BACKEND_ORIGIN`): the page origin is `https://localhost` (Android) /
`capacitor://localhost` (iOS), so the backend's CORS allowlist must accept those origins.

Not done here: push credentials are never in the repository — FCM needs the operator's `google-services.json` (M08;
without it Android push registration fails), APNs needs the Push capability and key (M07). Store packaging and
signing: [mobile store builds](../../docs/self-hosting/distribution.md#mobile-store-builds); the iOS build runs on the Mac (MV-01); emulator/device runs are development checks, not a merge gate.
