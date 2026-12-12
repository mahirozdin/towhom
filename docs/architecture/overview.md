# System architecture overview

> Last updated: 2026-12-09 — P7.04
> Source: blueprint §5.1–§5.6 · Owner of: ToWhom's core system model, the server-side sync trade-off, the system diagram, technology selection, backend module boundaries and deployment topology.

Related: [client architecture](client.md) · [provider integrations](providers.md) · [sync](sync.md) · [data model](data-model.md) · [decision engine](decision-engine.md) · [AI gateway](ai-gateway.md)

## Core model

**Status: [DECISION]** — ADR: [ADR-0005 Server-side sync ownership, no body persistence, credential vault](../adr/0005-server-side-sync-and-credential-vault.md)

- **Provider is the source of truth.** The user's IMAP/JMAP provider holds the real mailbox and performs transport. ToWhom sells no mailbox, address or MTA.
- **Backend is the single sync hub.** It holds provider credentials, keeps long-lived provider connections, pulls and pushes changes, transiently processes message content, runs the decision model, stores metadata and classification, delivers push, hosts the AI gateway, the agent API and billing. Because every message passes through the backend, classification is standardized: every user, plan and device gets the same model and the same result.
- **Client is a server-synced, offline-capable cache.** It talks only to the backend (HTTPS + WebSocket) — invariant **I-03**. It keeps a local database for instant UI and offline reading, an outbox for offline actions, and performs no model inference (**I-02**) and no provider connections (**I-03**). See [client architecture](client.md).
- **Self-hosted** is the same backend and the same client pointed at a custom server address. The official cloud being unavailable must not affect a self-hosted instance. A backend account is always required (**I-12**); see [custom server address](../self-hosting/deployment.md).
- **Mail bodies are not replicated persistently on the backend** (invariant **I-06**; see the [data ownership and retention matrix](data-model.md)). Metadata and classification outputs are persistent.

<sub>Blueprint §5.1</sub>

## Why server-side sync (recorded trade-off)

ADR: [ADR-0005](../adr/0005-server-side-sync-and-credential-vault.md)

| For (decisive) | Against (accepted cost) |
|---|---|
| Identical, free classification for everyone, 24/7, devices off | Backend stores full-mailbox credentials for every user — highest-value security target ([threat model](../security/threat-model.md)) |
| Zero inference and zero provider-protocol load on clients (owner requirement) | Free-tier cost: one or more long-lived provider connections per mailbox ([capacity and cost](../benchmarks/capacity-and-cost.md)) |
| Web client is possible (browsers cannot open IMAP/SMTP sockets) | "Sign in with Google/Microsoft" requires the publisher's own OAuth registration and, for Google, verification ([authentication reality](providers.md#authentication-reality)) |
| One sync implementation (Rust) instead of one per client platform | Privacy narrative is "transient processing", not end-to-end encryption |
| Agents, webhooks and push work while clients are offline | Operator outage stops sync for cloud users; self-hosting is the answer |

<sub>Blueprint §5.2</sub>

## Architecture diagram

```mermaid
flowchart TD
  subgraph PROV[Mail providers - source of truth]
    I[IMAP + SMTP submission<br/>Gmail, Workspace, Outlook.com, M365, iCloud, Yahoo, generic]
    J[JMAP<br/>Fastmail, Stalwart, Thundermail, generic]
  end

  subgraph B[Backend: official cloud or self-hosted - Rust]
    CM[Connection manager<br/>IDLE / poll / EventSource]
    SY[Provider adapters + sync workers]
    T[Transient MIME processing<br/>RAM only]
    DM[Decision Model Engine<br/>small open-weights model]
    DB[(PostgreSQL<br/>metadata, classification, config)]
    EV[Durable events + outbox]
    PU[Push / WebSocket / Webhooks]
    A[API gateway: REST + MCP<br/>auth, tenancy, policy, rate limits]
    AI[Context builder + AI Gateway]
    BILL[Entitlements / credit ledger]
    VAULT[Credential vault<br/>envelope encryption]
  end

  subgraph C[One TypeScript/React client]
    WEB[Browser / PWA]
    ELE[Electron: macOS, Windows, Linux]
    CAP[Capacitor: iOS, Android]
    LDB[(Local SQLite WASM + FTS5)]
  end

  I <--> CM
  J <--> CM
  CM --> SY
  SY --> T --> DM --> DB
  SY --> DB
  SY <--> VAULT
  DB --> EV --> PU
  A --> SY
  A --> DB
  A --> AI --> T
  A --> BILL
  WEB & ELE & CAP <-->|HTTPS: delta, body stream, actions<br/>WSS: invalidation| A
  WEB & ELE & CAP --- LDB
  PU --> WEB & ELE & CAP
  PU --> AG[External agents]
  AG <-->|REST / MCP| A
  AI <-->|explicitly authorized context| MP[Model providers: managed or BYOK]
```

<sub>Blueprint §5.3</sub>

## Technology selection

Rows marked "Feasibility gate G-0x" were "P0 gate" / "P0 benchmark gate" in the blueprint (Feasibility phase, blueprint P0); gate questions, evidence and fallbacks live in the [implementation plan](../reference/implementation-plan.md). Related ADRs: [ADR-0001](../adr/0001-single-client-codebase.md) (client, shells), [ADR-0002](../adr/0002-local-store.md) (client DB), [ADR-0003](../adr/0003-html-reader-sandbox.md) (HTML rendering), [ADR-0004](../adr/0004-composer-library.md) (composer), [ADR-0007](../adr/0007-postgres-jobs-outbox-leasing.md) (jobs/events), [ADR-0008](../adr/0008-decision-model.md) (decision model runtime), [ADR-0015](../adr/0015-retention-deletion-backup-region.md) (hosting region).

| Layer | Selection and reason | Status |
|---|---|---|
| Client language/UI | TypeScript (strict) + React; one adaptive component tree | **[DECISION]** (I-01) |
| Client build | Vite; code-split per route; tree-shaken design system | [DESIGN] |
| Desktop shell | Electron (bundled Chromium gives identical rendering on macOS, Windows, Linux) | **[DECISION]** |
| Mobile shell | Capacitor (system WebView + maintained plugins; no hand-written Swift/Kotlin feature code) | [DESIGN], Feasibility gate [G-01](../reference/implementation-plan.md) |
| Client DB | SQLite compiled to WASM with FTS5, in a dedicated Worker, persisted to OPFS; behind a `LocalStore` interface | [DESIGN], Feasibility gate [G-02](../reference/implementation-plan.md) |
| HTML rendering | Sandboxed iframe + DOMPurify on the client, after server-side sanitization | [DESIGN], Feasibility gate [G-03](../reference/implementation-plan.md) |
| Composer | Lexical (G-04 fallback; TipTap, the first candidate, failed large-document typing latency on WebKit) | Feasibility gate [G-04](../reference/implementation-plan.md) passed, iOS pending MV-01 — [ADR-0004](../adr/0004-composer-library.md) |
| Backend | Rust stable + Axum + Tokio; modular monolith with separate `api` and `worker` processes | [DESIGN] |
| Metadata DB | PostgreSQL with SQLx (or equivalent), transactions, row-level security | [DESIGN] |
| Jobs/events | PostgreSQL durable outbox and leased jobs first; a broker only if measurements demand it | [DESIGN] |
| Mail protocols | Rust IMAP/SMTP/JMAP/MIME crates with permissive licenses (candidates: `imap-codec`/`imap-next` or `async-imap`, `mail-parser`, `mail-send`, `jmap-client`) | Candidates; license and maintenance check in Feasibility gate [G-05](../reference/implementation-plan.md) |
| Decision model runtime | ONNX Runtime in-process or an isolated model-serving sidecar (Python `gliner2` or equivalent) | Feasibility benchmark gate [G-06](../reference/implementation-plan.md) |
| Auth | OIDC/OAuth 2.1 with PKCE, short-lived access tokens, rotating refresh tokens, passkeys evaluated | [DESIGN] |
| Transport | HTTPS JSON (OpenAPI), WebSocket invalidation, Web Push (VAPID), APNs, FCM, signed webhooks | [DESIGN] |
| Deploy | OCI images, Docker Compose for self-hosting; official cloud scales the same images horizontally | [DESIGN] |
| Hosting region | Official cloud starts in a single EU region | [PROPOSED] ([open item](../reference/open-items.md)) |

<sub>Blueprint §5.4</sub>

## Backend module boundaries

Each module is a crate under `backend/crates/`. Provider dependencies are restricted by invariant **I-04** (IMAP/SMTP and JMAP only).

- `domain`: canonical IDs, mail/thread model, commands, capabilities; no HTTP or DB dependency.
- `mime`: parser, canonicalization, HTML sanitizer (server pass), text extraction, quote/signature segmentation, attachment descriptors.
- `provider-core`: `ProviderAdapter` trait, typed errors, capability model (see [canonical contract](providers.md#canonical-contract)).
- `provider-imap`, `provider-jmap`: protocol adapters; `provider-presets`: per-provider configuration and quirks (see [provider presets](providers.md#provider-presets)).
- `connection-manager`: long-lived connections, IDLE/poll scheduling, per-account limits, reconnect/backoff.
- `provider-sync`: cursors, leases, reconciliation, backfill.
- `decision-engine`: state serialization, task registry, model client, calibration, versioning.
- `events`: transactional outbox, dispatcher, WebSocket, push, webhook delivery.
- `ai-gateway`: routing, BYOK secrets, policy, budgeting, structured output.
- `agent-api`: REST/MCP façade, scopes, approvals, webhook management.
- `tenancy`: organizations, teams, memberships, roles, grants, policy evaluation.
- `billing`: ledger, purchase events, entitlements, quotas.
- `service`: the shared application service layer behind REST and MCP: authentication, authorization, grants, quota and data access (P5.13).
- `server-api`: HTTP façade (axum): auth headers, validation, pagination, OpenAPI, `WS /v1/live`.
- `egress`: the SSRF egress guard (blueprint §14.1, added in P7.04): every outbound connection to a user-supplied or
  discovered target — IMAP/SMTP/JMAP hosts, webhook endpoints, BYOK/custom model URLs, the image proxy — is
  resolved, checked and pinned through it ([threat model](../security/threat-model.md#ssrf-egress-guard)).

Machine-checked layering (`npm run arch:check`, P4.11): `decision-engine` never depends on `ai-gateway` or an LLM
client crate, directly or transitively (I-05); the façades `server-api` (REST) and `agent-api` (REST/MCP) never
depend on `provider-*`, `connection-manager`, `provider-sync`, `mime`, `storage`, a database driver or a
mail-protocol crate — they reach mail and data only through the shared service layer (I-11). Only
`connection-manager` enables `storage`'s credential-decrypting feature `vault-open`, and only the vault module
touches `provider_secrets` (and its BYOK module `byok_secrets`, P13.04) (ARCH-VAULT, I-10, P5.08). `bin/api` and
`bin/worker` are composition roots that wire the layers and hold no request handlers of their own.

<sub>Blueprint §5.5</sub>

## Deployment topology

ADR: [ADR-0007 PostgreSQL jobs/outbox, at-least-once consistency, connection-manager leasing](../adr/0007-postgres-jobs-outbox-leasing.md) · Self-hosted bundle: [deployment](../self-hosting/deployment.md)

Load balancer/TLS → stateless `api` processes; `worker` processes (connection manager, sync, decision engine client, events, AI); PostgreSQL; optional Redis for caching/rate limiting only (never a source of truth).

- The decision model runs as a warm pool.
- Message bodies exist only in process memory; jobs carry IDs and pointers only (invariant **I-06**).
- Connection-manager workers own account leases with fencing epochs so two workers never drive the same mailbox.
- Priority lanes: incoming/interactive > catch-up > history backfill and custom-box rescoring.
- Sharding and partitioning are decided only from measurements (see [capacity and cost](../benchmarks/capacity-and-cost.md)).

<sub>Blueprint §5.6</sub>
