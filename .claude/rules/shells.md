---
paths:
  - "apps/shell-electron/**"
  - "apps/shell-capacitor/**"
---
# Shells — critical path

- **K1 extra gate:** `npm run verify:task -- <path>` plus `npm run invariants:check` (INV-LANG, INV-SHELL,
  INV-CLIENT-AI; shell checks wired in TODO P4). Mobile/Apple builds never run in CI; emulator/device runs are
  development checks, not a merge gate.
- **Invariants:** I-01 (one client codebase, thin shells), I-02 (no model inference on client).
- **Must:**
  - Shells hold configuration, packaging scripts and thin adapter glue only; every feature lives in `apps/client`.
  - Surface differences exist only behind `LocalStore` and `PlatformAdapter`; feature code branches only on
    capability flags those interfaces expose.
  - Electron: `contextIsolation` on, `sandbox` on, `nodeIntegration` off, strict IPC allowlist, no remote code,
    navigation locked to the app origin; the app is bundled, not remote-loaded.
  - Capacitor: the app bundle ships inside the binary; only maintained official/community plugins; WebView
    navigation locked.
  - Secrets per surface: Electron `safeStorage` (Keychain / DPAPI / libsecret); Capacitor Keychain/Keystore plugin.
  - Electron auto-update uses signed metadata with rollback; every release has hashes, SBOM, source tag,
    changelog and migration notes.
  - Server address control on the sign-in screen: HTTPS + valid certificate, `GET /v1/capabilities` handshake,
    instance identity shown; a custom address sends nothing to official auth, billing or telemetry (I-12).
- **Never:**
  - Hand-written Swift, Kotlin, Java, C#, C++ or Dart feature code without an owner-approved ADR; Rust on the client.
  - Embeddings, classifiers, local LLMs or WASM models in any shell or plugin.
  - Open a provider connection from a shell.
  - Ship or distribute the official app's APNs/FCM credentials.
  - Load app code remotely.
- **Traps:**
  - One web codebase holds the session on every surface: a missing hardening flag exposes all six surfaces.
  - Push is a wake-up hint with an opaque event ID; the client always reconciles by delta; delivery is never guaranteed.
  - Self-hosted push parity for official mobile binaries is not promised until the relay is verified (G-07).
  - Stores expect real native capability from web-view apps (G-09); iOS/macOS builds run only on the Mac build machine.
- **Detail:**
  - [Client rules](../../docs/architecture/client.md#client-rules) ·
    [Surface matrix](../../docs/architecture/client.md#surface-matrix) ·
    [Principle](../../docs/architecture/client.md#principle)
  - [Custom server address](../../docs/self-hosting/deployment.md#official-apps-with-a-custom-server-address) ·
    [Distribution](../../docs/self-hosting/distribution.md)
  - [ADR-0001](../../docs/adr/0001-single-client-codebase.md) ·
    [ADR-0013](../../docs/adr/0013-self-hosted-push-relay-custom-server.md) ·
    [ADR-0018](../../docs/adr/0018-ci-self-hosted-manual-local-merge-gate.md)
