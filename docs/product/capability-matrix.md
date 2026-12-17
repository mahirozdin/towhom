# Capability matrix

> Last updated: 2026-12-17 — P12.09, P12.14
> Source: blueprint §15.4, §19.2 (P4 exit gate) · Owner of: the published per-surface capability matrix (what each surface's PlatformAdapter offers)

The same feature contract applies to every surface ([distribution](../self-hosting/distribution.md#feature-contract-across-surfaces),
[ADR-0001](../adr/0001-single-client-codebase.md)). Feature code branches only on these flags
(`apps/client/src/platform/adapter.ts`); a flag is `yes` only when the surface really offers the capability, and the
UI never offers a missing one.

## Matrix

The web and Electron columns are **measured**: in `verify:smoke` the E01 journeys
(`apps/client/e2e/journeys.spec.ts`, `journeys-electron.spec.ts`) read what each surface's adapter reports and fail
when it differs from this table. Browsers are the builds pinned by `@playwright/test` on Linux; Electron is the
pinned runtime on Linux, and `electronCapabilities` does not depend on the desktop OS. The iOS and Android columns
come from `capacitorCapabilities` with the plugins the shell ships (`apps/shell-capacitor/package.json`) and a WebView
that offers WebCrypto, IndexedDB and `navigator.storage.persist` (`apps/client/tests/capability-matrix.test.ts`); the
Android column is also measured in the app's WebView by the optional `verify:smoke -- mobile` (`journeys-android.spec.ts`,
P12.14); the iOS and real-device confirmation is MV-03.

| Capability | Chromium | Firefox | WebKit | Electron | iOS | Android |
|---|---|---|---|---|---|---|
| `serviceWorker` | yes | yes | yes | no | no | no |
| `webPush` | yes | yes | yes | no | no | no |
| `nativePush` | no | no | no | no | yes | yes |
| `notifications` | yes | yes | yes | yes | no | no |
| `secureKeyStorage` | yes | yes | yes | yes | yes | yes |
| `fileSystemAccess` | yes | no | no | yes | no | no |
| `persistentStorage` | yes | yes | yes | yes | yes | yes |
| `shareSheet` | no | no | no | no | no | no |
| `biometrics` | no | no | no | no | no | no |
| `haptics` | no | no | no | no | no | no |
| `tray` | no | no | no | no | no | no |
| `autoUpdate` | no | no | no | no | no | no |
| `deepLinks` | yes | yes | yes | yes | yes | yes |

## Where surfaces differ

- **Background and push.** The web uses its service worker and Web Push; iOS and Android get APNs / FCM through
  the native push plugin; the desktop shell has no push channel of its own yet (no Web Push, no native push, no
  tray process).
- **Local notifications.** Shown by the browser and by Electron; on mobile only push notifications shown by the
  OS (the shell ships no local-notification plugin).
- **Files.** Native save/open dialogs where File System Access exists (Chromium, Electron); elsewhere a download
  link and a file input.
- **Key storage.** WebCrypto keys in IndexedDB on the web; the OS key store through the shell on desktop
  (safeStorage) and mobile (Keychain / Keystore), with the baseline fallback where the OS store is unavailable.
- **Not offered on any surface yet:** share sheet, biometrics, haptics, tray, signed auto-update. A capability
  added later changes this table in the same commit, and the journeys fail until it does.
