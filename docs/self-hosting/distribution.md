# Distribution

> Last updated: 2026-12-26 — P22.07, P17.02
> Source: blueprint §15.4 · Owner of: how each ToWhom surface is packaged, signed, updated and released

## Distribution per surface

| Surface | Distribution |
|---|---|
| Web | Versioned static assets + service worker, staged rollout by feature flag |
| macOS | Signed and notarized; Apple Silicon and Intel as two separate builds ([desktop targets](#desktop-targets)) |
| Windows | Signed installer |
| Linux | AppImage and deb (Flatpak evaluated, not shipped: [desktop targets](#desktop-targets)) |
| iOS | App Store/TestFlight |
| Android | Play (AAB) and a signed APK where permitted |

- Electron auto-update with signed metadata and rollback: [desktop auto-update](#desktop-auto-update).
- Store acceptance and signing/notarization pipelines are gate G-09 in the
  [implementation plan](../reference/implementation-plan.md); the local signing scripts and the store checklist
  are in [G-09 store review and signing dry run](../benchmarks/g09-store-signing.md). Mobile/Apple builds never run in CI in this
  project (invariant **I-18**, [ADR-0018](../adr/0018-ci-self-hosted-manual-local-merge-gate.md)).

<sub>Blueprint §15.4</sub>

## Web

- Versioned static assets: the Vite build hashes every asset name; the backend serves `/assets/*` as
  `immutable` and everything else (`index.html`) as `no-cache` (P16.01, `backend/crates/server-api/src/web.rs`),
  so a new release takes effect on the next load and old tabs keep their own consistent asset set.
- Staged rollout by feature flag: the instance's feature flags reach the client in `GET /v1/capabilities`
  (`features`); a feature ships dark and is turned on per instance.
- Service worker: one service worker per scope (`/sw.js`) serves both the app-shell cache and Web Push (P16.12,
  `apps/client/src/sync/appShellWorker.ts`). The build hands the worker its precache manifest (every file the app
  build wrote except source maps, `index.html` as `/`, versioned by a content hash; `vite.config.ts`). A production
  web app registers the worker on start; install precaches the build into `towhom-shell-<version>` and activates at
  once, activate drops earlier versions. Hashed files come from the cache; a page load goes to the network first (a
  new release still takes effect on the next load) and starts from the cached shell only when the network fails or
  the server answers 5xx. The backend's paths (`/v1`, `/mcp`, `/oauth`, `/api`, `/health`, `/.well-known/`, the
  same set the backend never serves from the bundle), other origins, writes and anything outside the build pass
  through and are never stored, so a page load of a backend path shows the server's real error (P16.15; `/oauth`,
  the MCP OAuth endpoints, P16.18). The dev server's worker has
  no manifest and caches nothing.

## Desktop targets

One source: `apps/shell-electron/packaging/targets.cjs` (the staging script, the updater's artifact kinds and this
table are kept in step by `apps/shell-electron/tests/packaging.test.cjs`).

| Platform | Arch | Artifact | Updates | Signing |
|---|---|---|---|---|
| macOS | arm64, x64 | dmg + zip | notify (Squirrel install with the signed build, TODO P16.11) | Developer ID + notarization (M07) |
| Windows | x64, arm64 | NSIS installer | notify (silent install with the signed build, TODO P16.11) | Authenticode (M09) |
| Linux | x64, arm64 | AppImage | self-install with rollback | signed update manifest + `SHA256SUMS` |
| Linux | x64, arm64 | deb | notify (the package manager owns the files) | signed update manifest + `SHA256SUMS` |

- **macOS architecture decision (P16.07):** two builds, arm64 and x64, not one universal binary: each download
  and each update is half the size, and the update feed already selects by platform and arch. Intel stays
  supported as long as the pinned Electron supports it.
- **Flatpak evaluated, not shipped (P16.07):** a Flathub app is built from source by Flathub and updated by
  Flatpak itself, so the signed self-update must stay off inside it; Electron's own sandbox needs the `zypak`
  wrapper inside the Flatpak sandbox; `safeStorage` needs the Secret Service portal. AppImage + deb cover the
  MVP; the updater already turns itself off inside a Flatpak (`FLATPAK_ID`, `/.flatpak-info`) so a later
  Flathub listing needs no shell change.

### Staging

`node apps/shell-electron/packaging/stage.cjs --client-dist apps/client/dist --out DIR --version X.Y.Z
--electron-dist <pinned electron dist> [--update-config FILE]` assembles a runnable unpacked app (Linux, Windows):
the pinned Electron runtime with its sample app removed, the binary renamed, and `resources/app` = the shell's
`src/`, the one client build (`client-dist/`, which the packaged shell serves), a `package.json` with the release
version, and the optional `update-config.json`. `SHA256SUMS` lists every app file sorted, so the same inputs stage
identically. The installer wrappers (AppImage, deb, NSIS, dmg) and their signing are TODO P16.11.

## Desktop auto-update

Code: `apps/shell-electron/src/updater.cjs`, tests `apps/shell-electron/tests/updater.test.cjs`.

- **Configuration:** a build carries `update-config.json` = `{ feedUrl (https), channel, official, keys: [{ id,
  publicKey }] }` (Ed25519 public keys only). A build without it (development, an own build without a feed) has
  no updater.
- **Feed:** one JSON document `{ manifest: base64(bytes), signatures: [{ keyId, sig }] }`; the Ed25519 signature
  covers the exact manifest bytes. The manifest (`schema: 1`, product `towhom-desktop`) holds `channel`,
  `version`, optional `minimumVersion`, `rolloutPercent` and one artifact per platform/arch/kind with an https
  URL, `sha256` and `size`. Nothing in it is used before one signature from a configured key verifies; key
  rotation = the feed is signed by the old and the new key while builds trusting either are in the field.
- **Selection:** only a newer version on the build's channel for its own platform/arch/kind; a version that was
  rolled back is never offered again; the feed is never a downgrade path. Staged rollout: a local bucket
  (SHA-256 of a random installation ID and the version, never sent) below `rolloutPercent`; below
  `minimumVersion` the update is required for every installation.
- **Integrity:** a download is installed only when its size and SHA-256 equal the signed manifest's. An update
  replaces the whole app; no code is loaded remotely.
- **I-12:** the official feed (`official: true`) is never called while the app's server is a custom address; a
  check passes the server's `official` flag from the capabilities handshake. The renderer → shell check call
  and the `autoUpdate` capability flag land with the official feed (TODO P16.11).

### Rollback

Code: `apps/shell-electron/src/rollback.cjs`, `src/updateLifecycle.cjs`; tests `tests/rollback.test.cjs`.

- The AppImage install keeps the running file as `<AppImage>.previous` and moves the verified download over it
  with one rename. The new version then runs on trial: each launch counts, and the shell marks it healthy when its
  window is ready. After two launches that never got there it restores `.previous`, relaunches it and records the
  version as rolled back. While an installed update is still pending (not yet relaunched, or on trial) a further
  check installs nothing (`update-pending`), so `.previous` always holds the last build that worked. State: `update-state.json` in the profile directory (atomic write; a corrupt file
  never blocks a launch).

<sub>Blueprint §15.4</sub>

## Mobile store builds

Code: `apps/shell-capacitor` (`scripts/native.cjs`, `src/privacy.cjs`), packaged with the G-09 scripts
(`spikes/G-09/scripts/sign.mjs`, P3.03); tests `apps/shell-capacitor/tests/{privacy,release,nativePatch}.test.cjs`.

| Command (in `apps/shell-capacitor`) | Host | Output in `release/<target>/` (gitignored) |
|---|---|---|
| `pnpm run package:android [-- --mode signed]` | Linux or Mac, Android SDK + JDK | Play AAB + release APK (unsigned, or AAB `jarsigner` + APK `zipalign` / `apksigner`), `SHA256SUMS` |
| `pnpm run package:ios [-- --mode signed]` | Mac (MV-01) | unsigned `.xcarchive.zip`, or signed archive + App Store Connect `.ipa`, `SHA256SUMS` |

- The plan's build step is the shell's `stage:<target>` script: client build, shell policy check, generated native
  project with its patches. Credentials, CI refusal and host rules are the G-09 ones
  ([signing scripts](../benchmarks/g09-store-signing.md#signing-scripts)); signed APK and AAB use the same upload key.
- **Store-review preflight:** a mobile target is judged on the Capacitor config only; the shipping config has no
  blocker and no warning (store checklist S-03).
- **Privacy declarations (S-05, S-06):** one data inventory in `src/privacy.cjs` gives the app target's
  `PrivacyInfo.xcprivacy` (written into `ios/App/App` and added to the target's resources by `native.cjs`) and the
  Play data safety answers. Declared: email address, emails (metadata only; bodies are never stored, I-06), other
  user content, user ID, device ID (push token), purchase history; each linked to the user, app functionality only,
  never tracking, never shared. Not declared: location, contacts, media, diagnostics (no telemetry ships; when the
  opt-in telemetry of I-15 ships, its type is added in the same change). Draft answers, checked against the stores'
  current forms at submission (P18.03, M19); not a compliance claim.
- **Android permissions (S-12):** allowlist INTERNET, POST_NOTIFICATIONS and the Firebase Messaging set
  (ACCESS_NETWORK_STATE, WAKE_LOCK, `c2dm.permission.RECEIVE`, the app-scoped dynamic-receiver permission); checked on
  the app manifest at every generation and on the merged manifest after a Gradle build.
- **Account deletion (S-04):** the official iOS and Android apps reach Settings → Privacy and data → Delete my account
  (`DELETE /v1/me`, step-up protected, P12.11) like every surface; the web client answers the public link
  `/delete-account` without a session (what deleting does, the ADR-0015 retention rule and the steps, above the
  sign-in). The Play listing's URL is `accountDeletionUrl(<official web origin>)` from `src/privacy.cjs` (origin waits
  for M03; entered at submission, M19); the data safety answer to "users can request deletion" is yes. Tests:
  `apps/client/tests/store-account-deletion.test.tsx`, `tests/privacy.test.cjs` (P16.13).
- Device checks of the built apps are MV-03; nothing here runs in CI (I-18).

<sub>Blueprint §15.4</sub>

## Release contents

Every release has:

- hashes;
- SBOM;
- source tag;
- changelog;
- migration notes.

<sub>Blueprint §15.4</sub>

Built by `infra/scripts/release.py assemble` (P16.08; tests `infra/scripts/test_release.py`; how to run it:
[own build](own-build.md)). One release directory holds the artifacts and:

| File | Content |
|---|---|
| `SHA256SUMS` | SHA-256 of every artifact and metadata file below (`sha256sum -c` format) |
| `sbom.cdx.json` | CycloneDX 1.6 SBOM of `pnpm-lock.yaml` and `backend/Cargo.lock` at the tag: npm and crates.io purls with the lockfile hashes |
| `release.json` | Version, source tag `vX.Y.Z`, its commit, the previous tag, `sourceDateEpoch` |
| `CHANGELOG.md` | Commits since the previous tag grouped by type; `type!:` or `BREAKING CHANGE:` first |
| `MIGRATIONS.md` | Backend migrations added since the previous tag with their header line; backup-first upgrade note |
| `IMAGES` | Container images as `name@sha256:…` (the digests a deployment pins in `TOWHOM_*_IMAGE`) |
| `platforms.json` | The minimum OS/browser pins below |
| `perf-report.json` | The passing performance report of the tagged commit (`perf_budget.py release`, P17.02): every §16.1 metric, its status and its records with their setup; `assemble` refuses without it, so a regression blocks the release ([release gate](../benchmarks/performance-budget.md#e19-coverage-and-release-gate)) |
| `provenance.intoto.dsse.json` | in-toto v1 statement, SLSA v1 provenance (subjects = `SHA256SUMS` + `IMAGES`; source tag commit, toolchain and lockfile digests), in a DSSE envelope signed with Ed25519 |

- **Refusals:** no tag `vX.Y.Z`, the tag not on `HEAD`, uncommitted changes, a pin below a dependency floor, or a
  released migration that was changed or removed since the previous tag (SQLx refuses a changed applied
  migration) → exit 1 and nothing is written.
- **Deterministic:** timestamps come from the tagged commit; the same tag and artifacts give byte-identical
  metadata, signature included (Ed25519 is deterministic).
- **Verification:** `release.py verify --dir DIR --pubkey release-signing.pub.pem` checks the signature, that the
  signed subjects equal `SHA256SUMS` + `IMAGES`, every file hash, and that no file is unlisted.
- **Signing key:** `release.py keygen` (OpenSSL 3, Ed25519). The official key and where releases are published
  belong to the official release host (M12); an own build signs with its own key.

## Feature contract across surfaces

- The same feature contract applies to all surfaces, with a published capability matrix where a surface
  differs (for example background behavior): [capability matrix](../product/capability-matrix.md).
- Minimum OS and browser versions are pinned after the Feasibility phase (blueprint P0): pinned in P16.08, see
  [below](#minimum-os-and-browser-versions).

Shell architecture is in the [client architecture](../architecture/client.md); self-hosted push differences
are in [deployment](deployment.md#push-for-official-mobile-binaries-on-self-hosted-backends).

<sub>Blueprint §15.4</sub>

## Minimum OS and browser versions

Source: [`infra/release/platforms.json`](../../infra/release/platforms.json) (P16.08). Each pin is the floor the
pinned dependencies declare; `release.py pins` reads those floors from the installed packages and fails when a pin
is below one, so a dependency bump that raises a floor fails the next release until the pin follows.

| Surface | Minimum | Floor from |
|---|---|---|
| Web | Chrome / Edge 111, Firefox 114, Safari 16.4 | Vite 8 default build target; the local store's OPFS sync access handles are available there |
| macOS | 13 Ventura (arm64, x64) | Electron 45 |
| Windows | 10 (x64, arm64) | Electron 45 |
| Linux | x64, arm64 distributions supported by Chromium and their maker | Electron 45 |
| iOS | 16.4 | Capacitor 9 needs 16; the web view is the OS's WebKit, so the Safari 16.4 target applies |
| Android | 8.0 (API 26), Android System WebView ≥ 111 | Capacitor 9 `minSdkVersion`; the client build target |

Safari and iOS behaviour at these versions is unverified until MV-01; a higher pin is a product decision, never a
silent change.
