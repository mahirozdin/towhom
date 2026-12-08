# ADR-0002: Local store: SQLite WASM/OPFS, FTS tokenizer, encryption per surface

- **Status:** Proposed — pending G-02
- **Date:** 2026-12-03
- **Sources:** blueprint §6.4, §8.6, §6.2, §5.4, §9.5, §14.1, §19.1, §20.2
- **Invariants:** I-01, I-02, I-10

## Context

The client is a server-synced, offline-capable cache ([ADR-0005](0005-server-side-sync-and-credential-vault.md)): it needs
a local database for instant UI, offline reading and local full-text search on six surfaces from one codebase
([ADR-0001](0001-single-client-codebase.md)). v1.0 placed this in a Rust client core; v2.0 removed the Rust client core
([decision log](../reference/decisions.md)).

Forces:

- Browsers can evict storage; mobile web views (iOS, Android) are the least certain runtime for SQLite WASM + OPFS.
- Search must handle Turkish casing and diacritics (ı/İ, ş, ğ, ç, ö, ü) and CJK tokenization; Turkish is first-class (D-02).
  The blueprint states that the tokenizer choice is an ADR ([cache and search](../architecture/sync.md#cache-search-threading-and-attachments)).
- Bodies and attachments on the client must be encrypted at rest, but each surface has a different secret store.
- Device theft / shared browser is a listed threat ([threat model](../security/threat-model.md)).

## Decision

- **[DESIGN], feasibility gate G-02 (blueprint P0):** SQLite compiled to WASM with FTS5, in a dedicated Worker, persisted to OPFS (web uses the OPFS-backed
  VFS), behind the `LocalStore` interface. Electron uses the same WASM path by default; iOS/Android use the same WASM path
  if G-02 passes, otherwise a maintained native SQLite plugin behind `LocalStore` ([surface matrix](../architecture/client.md#surface-matrix)).
- The app requests persistent storage and shows actual quota. The cache is always rebuildable from the backend, and the UI states this.
- **[PROPOSED]** Offline cache scope is user-controlled per mailbox (7 / 30 / 90 / 365 days or full); default 30 days
  web/mobile, 90 days desktop. Narrowing the scope purges local data only.
- Bodies and attachments are encrypted at rest with a key held in the surface's secret storage: web — non-extractable WebCrypto
  key in IndexedDB; Electron — `safeStorage` (Keychain / DPAPI / libsecret); mobile — Keychain / Keystore plugin. On web this
  protects against casual disk access, not a compromised browser profile; the UI says so. Provider credentials and BYOK keys are
  never stored on the client (I-10).
- Everything is namespaced by backend instance ID and organization; changing the server address creates a separate encrypted
  local profile, and data from one instance is never sent to another.
- Sign-out default: delete the local cache; "Keep locked offline archive" is a separate explicit option. An explicit
  "public computer" sign-in mode keeps no persistent cache.
- Purge is transactional; because secure deletion on SSDs is not guaranteed, crypto-erase by key rotation is used.
- Local FTS5 covers normalized subject, body text and participants; local results first, with coverage stated.
- Client schema (`accounts`, `folders`, `messages`, … `fts_messages`): [data model](../architecture/data-model.md).
  Detail: [local storage and offline](../architecture/client.md#local-storage-and-offline).
- **Open:** FTS tokenizer choice, FTS index protection approach and key lifecycle per surface are decided from G-02 evidence
  ([open items](../reference/open-items.md)).

### Pending evidence (G-02)

- **Question:** Does SQLite WASM + FTS5 + OPFS work on all six surfaces (incl. iOS and Android web views), with an
  encryption approach, Turkish tokenization and acceptable quota behavior?
- **Evidence required:** per-surface spike results (persistence, eviction/quota, FTS index protection, Turkish and CJK
  tokenization tests) recorded in `docs/benchmarks/` and this ADR; local list/search measured against the [performance budget](../benchmarks/performance-budget.md).
- **Fallback (blueprint):** maintained native SQLite plugin behind `LocalStore` on the failing surface.
- **Result:** Partly run (P1.04, 2026-12-08); verdict with tokenizer and encryption in P1.05.
- **Evidence (2026-12-08, P1.04, SQLite WASM 3.54.1 + FTS5, `opfs-sahpool` VFS in a Worker, 100k rows):**
  **pass** in Chromium 156, Firefox 161, Electron 45 (Linux) and Android WebView 156 (API 37 emulator): seeds
  100k rows (0.8–2.7 s + FTS 0.2–1.2 s), persists across relaunch, rebuilds after a wipe / app-data clear;
  warm first page 0.3–1 ms, search top 50 7–16 ms (selective) / 35–78 ms (57% of rows match) — within the
  [TARGET] 50 ms list and 100 ms search. `persist()` granted only in Electron (best-effort elsewhere), quota ≥ 6 GB.
  WebKitGTK **fails** (no sync access handles; not a product surface). iOS/Safari: **pending MV-01**.
  Detail: [G-02 local store](../benchmarks/g02-local-store.md).
- **Partial evidence (2026-12-08, P1.03, OPFS only — no SQLite yet):** an OPFS probe in a Worker
  (`createSyncAccessHandle`, 1 MiB write/read-back, launch counter) passes in Electron (Linux K1; macOS M4, 5/5,
  data persists across launches, `persist()` granted, quota ~95 GB) and in Capacitor WKWebView on the iOS 27.2
  simulator (10/10 round-trips, data persists across relaunches and simulator reboots, quota 9.8 GB) — but
  WKWebView does **not** grant `persist()`, so iOS storage is best-effort (evictable). iPhone: **pending MV-01**.
  Detail: [G-01/G-02 Apple run kit](../benchmarks/g01-apple-run-kit.md).

## Alternatives

- **Maintained native SQLite plugin behind `LocalStore`** — the per-surface fallback if G-02 fails; kept behind the same
  interface so feature code does not change (I-01).
- **Local store inside a Rust client core (v1.0)** — removed from product.
- **No persistent local cache (status quo of a thin web client)** — rejected for normal use: offline reading, instant UI and
  local search are MVP scope; it survives only as the explicit "public computer" mode.

## Consequences

- Browser eviction is tolerated because the cache is rebuildable; users may re-download after eviction.
- Web at-rest encryption is weak against a compromised browser profile; stated honestly in the UI.
- Separate local profiles per backend instance multiply storage for users of several servers.
- Accepted High risk "one web codebase must feel native on phones" depends partly on this gate (G-02) ([risks](../reference/risks.md)).

## Enforcement

- Acceptance tests ([acceptance matrix](../quality/acceptance-matrix.md)): **E04** offline + reconnect; **E03** switching server
  address creates a separate local profile; **E12** Turkish/English search tokenization; **E19** local list/search budgets.
- Client test suite: local DB migration and offline/online transition tests ([testing](../quality/testing.md)).
- I-01: surface branching only inside `LocalStore`/`PlatformAdapter` — `invariants:check` INV-SHELL plus review.
- Phase wiring (TODO): G-02 spike in P1; `LocalStore` implemented in P6; search in P11; E03/E04/E12/E19 run in P17.
