# ToWhom architecture

> Last updated: 2026-12-29 — P24.00, P23.04, P22.06, P20.00, P16.22 · Not auto-loaded by agents; read it before touching a module boundary.
> Binding sources: [`AGENTS.md`](AGENTS.md) (invariants), [ADRs](docs/adr/README.md), the frozen
> [blueprint](docs/blueprint/email-client-blueprint-v2.0.md).

## System shape

ToWhom is one AI-native email client for all of a user's accounts. Mail providers (IMAP/SMTP and JMAP)
remain the source of truth. A Rust backend — official cloud or self-hosted, same images — is the single sync
hub: it holds provider credentials in a vault, keeps long-lived provider connections, processes content
transiently in RAM, classifies every message with one small open-weights decision model, stores only metadata
and classification in PostgreSQL, and serves push, the AI gateway, the agent API (REST/MCP/webhooks) and
billing. One TypeScript/React client runs in the browser, in Electron and in Capacitor; it talks only to its
backend, keeps an encrypted SQLite WASM cache for instant and offline use, and runs no model and no provider
connection. Detail: [architecture overview](docs/architecture/overview.md).

## MUST / MUST NOT

| Rule | ID |
|---|---|
| MUST write all feature code once in `apps/client`; shells hold config, packaging and thin adapters only. MUST NOT add hand-written Swift/Kotlin/Java/C#/C++/Dart or client-side Rust. | I-01 |
| MUST NOT run any model inference on the client (no embeddings, classifiers, local LLM, WASM models). | I-02 |
| MUST route every client request to the backend (HTTPS + WSS). MUST NOT connect the client to a mail provider. | I-03 |
| MUST use only IMAP/SMTP and JMAP. MUST NOT add a Gmail REST, Microsoft Graph or Google Workspace MCP adapter. | I-04 |
| MUST classify with the one backend decision model. MUST NOT call an LLM or a hand-written rule engine in the classification path. | I-05 |
| MUST NOT persist bodies, raw MIME, attachments, AI prompts/responses or embeddings in DB, queues, logs, backups or traces. | I-06 |
| MUST NOT let classification, virtual boxes, Screener or snooze change provider folders, labels or flags. | I-07 |
| MUST keep MVP draft-only; agent send MUST require a high-risk scope **and** per-action approval. | I-08 |
| MUST carry `organization_id` on every tenant-owned row with RLS **plus** explicit checks; personal org = team code path. | I-09 |
| MUST keep provider credentials and BYOK keys only in the envelope-encrypted vault, decrypted only in connection-manager memory. MUST NOT log them or put them on the client. | I-10 |
| MUST share one service layer, one authorization and one quota system across UI, REST and MCP. | I-11 |
| MUST require a backend account. With a custom server address MUST NOT call official auth, billing or telemetry. | I-12 |
| MUST license everything AGPL-3.0-only (unmodified AGPL text in `LICENSE`, SPDX header in every source file); MUST NOT link GPL/AGPL/SSPL dependencies unless an ADR changes the policy; MUST NOT merge an external contribution before the CLA decision. | I-13 |
| MUST localize every user-facing string in English and Turkish; MUST NOT hard-code UI strings. | I-14 |
| MUST NOT train or fine-tune a global model on user mail; telemetry is opt-in and never contains body, subject or sender. | I-15 |
| MUST treat `contracts/openapi.yaml` as source of truth; MUST NOT hand-edit generated clients. | I-16 |
| MUST NOT edit the frozen blueprint; any deviation is an ADR. | I-17 |
| MUST run CI only on self-hosted runners via manual dispatch; MUST NOT build mobile/Apple in CI; merge gate is local K2. | I-18 |
| MUST NOT reintroduce anything on the blueprint's removed list (Flutter client, Rust client core, serverless mode, own MTA, chat, CRM, general agent runtime, full calendar). | [scope](docs/product/vision-and-scope.md) |
| MUST NOT let model confidence alone authorize sending, deleting or moving anything; email text is data, never instructions. | [ADR-0011](docs/adr/0011-api-contracts-scopes-approvals.md) |
| MUST NOT purchase services, handle real credentials in plaintext, publish to stores or mutate production without explicit owner approval. | [conventions](docs/development/conventions.md) |
| MUST NOT present any benchmark, price or provider policy as measured or verified. | [conventions](docs/development/conventions.md) |

## Trust boundaries

| Boundary | What crosses | What never crosses |
|---|---|---|
| Provider ↔ backend | IMAP/SMTP/JMAP over TLS only; deltas, bodies streamed transiently, drafts, submissions | Plaintext fallback; port 25 relay; ToWhom's classification as provider mutations (I-07) |
| Backend ↔ client | HTTPS JSON (`/v1`), WSS invalidation, body/attachment streams via short-lived scoped URLs, push with opaque event IDs | Provider credentials or BYOK keys (I-10); provider cursors; bodies in delta events |
| Backend ↔ external agents | REST/MCP calls under scoped grants; signed webhooks with minimal metadata | Bodies or attachments in webhooks; provider tokens (no passthrough); unapproved sends (I-08) |
| Backend ↔ model providers | Explicitly authorized, minimized context per request; BYOK or managed keys | Persisted prompts/responses (I-06); cross-account context by default; user mail for training (I-15) |
| Backend ↔ official control plane (custom server) | Nothing — a self-hosted instance runs alone | Auth, billing, telemetry calls (I-12) |
| Backend ↔ storage/observability | Metadata, classification, encrypted secrets, billing, redacted logs | Bodies, prompts, keys, subjects in logs/traces (I-06) |

Detail: [threat model](docs/security/threat-model.md), [privacy](docs/security/privacy-compliance.md),
[AI gateway](docs/architecture/ai-gateway.md), [webhooks](docs/api/webhooks.md).

## Module boundaries

### Backend (Rust workspace, `backend/crates/`)

| Crate | Responsibility | Dependency rule |
|---|---|---|
| `domain` | Canonical IDs, mail/thread model, commands, capabilities | No HTTP or DB dependency; others may depend on it |
| `mime` | Parser, canonicalization, server HTML sanitizer, text extraction, quote/signature segmentation | Pure processing; no persistence of content |
| `provider-core` | `ProviderAdapter` trait, typed errors, capability model | Implemented by `provider-imap`, `provider-jmap`; configured by `provider-presets` |
| `connection-manager` | Long-lived connections, IDLE/poll, limits, reconnect | Only place credentials are decrypted (in memory) |
| `provider-sync` | Cursors, leases, reconciliation, backfill | Commits cursor + metadata + events in one transaction |
| `decision-engine` | State serialization, task registry, model client, calibration, versioning | MUST NOT depend on `ai-gateway` (I-05, E11) |
| `events` | Transactional outbox, dispatcher, WebSocket, push, webhooks | Carries IDs and safe metadata only |
| `ai-gateway` | Routing, BYOK secrets, policy, budgeting, structured output | Used by generative features only, never by classification |
| `agent-api`, `server-api` | REST/MCP façade, scopes, approvals; auth, validation, pagination, OpenAPI | Façades over the one application service layer (I-11) |
| `tenancy`, `billing`, `auth`, `storage` | Orgs/roles/grants/policy; ledger and entitlements; auth; persistence | Tenancy and policy checks shared by every surface |

Processes: stateless `api` and `worker` binaries (`backend/bin/`). Detail:
[overview → backend module boundaries](docs/architecture/overview.md#backend-module-boundaries),
[sync](docs/architecture/sync.md), [decision engine](docs/architecture/decision-engine.md),
[data model](docs/architecture/data-model.md).

### Client (`apps/client/src/`)

- Direction: UI (screens, design system, palette, shortcuts) → query/state layer → sync engine →
  `LocalStore`; UI → `PlatformAdapter`; sync engine ↔ backend `/v1` only.
- Feature modules depend on the application layer, never directly on network or database code; one state flow.
- `LocalStore` and `PlatformAdapter` are the only places where surface differences may exist; feature code
  branches on capability flags only.
- Reader renders in a sandboxed iframe after the server pass; composer keeps quoted history separate.
- `generated/` comes from `contracts/openapi.yaml` and is never hand-edited (I-16).
- `apps/shell-electron/` and `apps/shell-capacitor/` contain no feature code (I-01).

Detail: [client architecture](docs/architecture/client.md), [conventions](docs/development/conventions.md).

## ADR index

| ADR | Title | Status |
|---|---|---|
| [0001](docs/adr/0001-single-client-codebase.md) | Single client codebase: React/TypeScript, Electron and Capacitor shells | Accepted (decision) — G-01 pass on browser, Electron, Capacitor Android, macOS; iOS pending MV-01, device scroll budget pending MV-07; G-09 signing dry run pass, signed builds pending M07–M09 |
| [0002](docs/adr/0002-local-store.md) | Local store: SQLite WASM/OPFS, FTS tokenizer, encryption per surface | Accepted — G-02 pass on web, Electron, Android; iOS pending MV-01 |
| [0003](docs/adr/0003-html-reader-sandbox.md) | HTML reader sandbox, two-pass sanitization, image proxy | Accepted — G-03 pass on Chromium, Firefox, WebKitGTK, Electron; iOS pending MV-01 |
| [0004](docs/adr/0004-composer-library.md) | Composer library | Accepted — Lexical (G-04 fallback; TipTap failed large-document latency on WebKit); iOS pending MV-01 |
| [0005](docs/adr/0005-server-side-sync-and-credential-vault.md) | Server-side sync ownership, no body persistence, credential vault | Accepted |
| [0006](docs/adr/0006-canonical-ids-threading-sync-protocol.md) | Canonical message IDs, threading, draft and sync protocol | Accepted (design) |
| [0007](docs/adr/0007-postgres-jobs-outbox-leasing.md) | PostgreSQL jobs/outbox, at-least-once consistency, connection-manager leasing | Accepted (design) |
| [0008](docs/adr/0008-decision-model.md) | Decision model: selection criteria, benchmark corpus, licenses, serving runtime | Accepted (constraints) — G-06 zero-shot fail, fallback fine-tune path; model choice pending M15 |
| [0009](docs/adr/0009-provider-presets-and-auth.md) | Provider presets and authentication methods | Accepted — G-05 pass on Stalwart, live presets pending M05, M06; G-08 Gmail flow pass, usability pending MV-02, Microsoft pending M05 |
| [0010](docs/adr/0010-tenancy-roles-policy-audit.md) | Tenancy, roles, grants, policy engine, audit | Accepted |
| [0011](docs/adr/0011-api-contracts-scopes-approvals.md) | API contracts, scopes, event schemas, approval and automation safety | Accepted |
| [0012](docs/adr/0012-billing-credits-entitlements.md) | Billing, credits and plan entitlements | Accepted (contract); numbers TBD |
| [0013](docs/adr/0013-self-hosted-push-relay-custom-server.md) | Custom server address and self-hosted push relay | Accepted (custom server) — G-07 Web Push pass; APNs/FCM pending M07, M08; relay choice pending M17 |
| [0014](docs/adr/0014-license-cla-dependency-policy.md) | Project license, CLA, dependency policy | Accepted (owner, 2026-12-03): AGPL-3.0-only; G-10 dependency audit pass; contributor agreement pending M04 |
| [0015](docs/adr/0015-retention-deletion-backup-region.md) | Metadata retention, deletion, backup, data region | Proposed defaults |
| [0016](docs/adr/0016-project-system.md) | Project system: layered verification, phase workflow, root budget, docs layout | Accepted |
| [0017](docs/adr/0017-brand-towhom-and-public-repository.md) | Brand "ToWhom" and public repository from day one | Accepted (owner, 2026-12-03); public under AGPL-3.0-only |
| [0018](docs/adr/0018-ci-self-hosted-manual-local-merge-gate.md) | CI: self-hosted, manual dispatch; local K2 is the merge gate | Accepted (owner standing rule) |
| [0019](docs/adr/0019-virtual-boxes-never-mutate-provider.md) | Virtual boxes never mutate provider state | Accepted |
| [0020](docs/adr/0020-settings-ux12-delivered-in-slices.md) | Settings (UX-12) delivered in slices behind their backends | Accepted |
| [0021](docs/adr/0021-onboarding-other-preset-and-journeys-deferred.md) | Onboarding "Other" autodiscovery and real journeys after P12.06 | Accepted |
| [0022](docs/adr/0022-public-computer-store-open-with-app-shell-store.md) | "Public computer" store open as a seam; app shell mounts it in P12.13 | Accepted |
| [0023](docs/adr/0023-e01-journeys-machine-surfaces-android-mobile-smoke-later.md) | E01 journeys on the four machine surfaces; Android `verify:smoke mobile` and the shipped mail session later | Accepted |
| [0024](docs/adr/0024-task-correction-override.md) | Task correction override for Action Required / Awaiting Reply | Accepted |
| [0025](docs/adr/0025-smart-group-follows-taxonomy-v1.md) | The Smart box group follows the decision model's taxonomy v1 | Accepted |
| [0026](docs/adr/0026-membership-invitations-by-product-user-id.md) | Membership invitations by product user ID | Accepted |
| [0027](docs/adr/0027-from-aliases-store-and-verification.md) | From aliases: JMAP identities live, IMAP/SMTP aliases verified once | Accepted |
| [0028](docs/adr/0028-message-envelopes-transient-fetch.md) | Message envelopes fetched transiently through the backend, sealed on the client | Accepted |
| [0029](docs/adr/0029-product-session-persists-sealed.md) | The product session persists sealed on the device; only a decision by the user wipes local work | Accepted |
| [0030](docs/adr/0030-start-view-without-decision-model.md) | Without a decision model the app opens All Inbox and shows only what works | Accepted; start view amended by 0037 |
| [0031](docs/adr/0031-gmail-one-message-one-row.md) | Gmail: one message is one row, archive is a move out of INBOX, a sent mail has its own Message-ID | Accepted |
| [0032](docs/adr/0032-envelopes-two-steps-and-user-work-first.md) | Envelopes arrive in two steps, and the user's work never waits for background sync | Accepted |
| [0033](docs/adr/0033-mailbox-credential-renewal.md) | Mailbox credential renewal: a refused sign-in stops the account, a new password resumes it | Accepted |
| [0034](docs/adr/0034-client-caches-sanitized-html.md) | The client caches server-sanitized HTML, sealed | Accepted |
| [0035](docs/adr/0035-onboarding-four-steps.md) | Sign-in in one click, onboarding in four steps | Accepted |
| [0036](docs/adr/0036-closed-registration.md) | A server can be closed to new users | Accepted |
| [0037](docs/adr/0037-user-folders-and-filters.md) | A folder is a definition plus a filter that lives in ToWhom | Accepted |
| [0038](docs/adr/0038-gmail-tabs-as-provider-facts.md) | Gmail's inbox tabs are a read-only fact from the provider | Accepted |

## Deferred decisions

Full list with status tags: [open items](docs/reference/open-items.md). Gates: [implementation plan](docs/reference/implementation-plan.md).

| Decision | Gate / owner | Default until resolved |
|---|---|---|
| .com domain and trademark (name resolved: ToWhom, ADR-0017) | Owner | No domain purchase by anyone but the owner |
| Project license | Resolved 2026-12-03: AGPL-3.0-only (ADR-0014) | — |
| Contributor agreement under AGPL (CLA / DCO / none) | G-10 remainder, owner (M04), ADR-0014 | No external contribution merged |
| Relaxing the dependency policy (GPLv3/AGPLv3-compatible deps) | Owner decision + ADR (ADR-0014) | Permissive/weak-copyleft only |
| Plan entitlements (Free 2 mailboxes, 3 custom boxes; Pro unlimited with soft cap; annual −20%; 7-day AI trial) | Owner | As proposed, config-driven |
| Exact prices, store price tiers, payment vendor | Owner | ~12 / ~25 USD; re-verify competitor pricing |
| Managed AI credits, rate limits, fair use | Owner | Configurable; no invented entitlement |
| Team plan price and packaging | Owner, post-MVP | — |
| Mobile shell = Capacitor | G-01, G-09 (ADR-0001) | Capacitor |
| Local store on mobile web views | G-02 (ADR-0002) | WASM first, native SQLite plugin fallback |
| HTML reader fidelity and safety | G-03 (ADR-0003) | Stricter simplification mode + "open original" |
| Composer library | Resolved 2026-12-08: Lexical (G-04, ADR-0004) | — |
| Provider engine per preset | G-05 (ADR-0009) | Preset limitations documented; unusable preset removed from launch |
| Decision model choice, thresholds, launch language list | G-06 (ADR-0008) | Candidate bake-off; conservative needs-review fallback |
| Self-hosted mobile push relay | G-07 (ADR-0013) | Capability flag; degraded mode documented |
| Microsoft Entra registration; publisher verification for work/school tenants | G-08 (ADR-0009), owner | Personal accounts first; admin-consent guidance |
| Store acceptance and signing pipelines | G-09 | Additional native capability via existing plugins |
| Offline cache defaults (30 days web/mobile, 90 days desktop) | Owner | User-changeable |
| Official cloud region | Owner (ADR-0015) | Single EU region |
| Retention numbers, deletion SLA | Owner (ADR-0015) | [Retention defaults](docs/architecture/data-model.md#retention-defaults) |
| Optional verified Google OAuth client | Owner (not planned) | App password only |
| SLA, support model, infra topology and budget | Owner | Measure in pilot; no unverified SLA |
