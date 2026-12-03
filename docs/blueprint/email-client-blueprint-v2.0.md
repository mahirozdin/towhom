# PROJECT BLUEPRINT v2.0 — AI-Native Email Client (source-available, self-hostable)

> **Version:** 2.0 • **Decision date:** 1 December 2026 • **Supersedes:** Blueprint v1.0 (1 December 2026)
> **Status:** Product scope confirmed by owner; technical validation (P0 gates) and implementation pending
> **Brand:** TBD (name and .com domain not selected; see §20.2) • **Working codename:** Email Client
> **Purpose:** The single product and technical reference for the owner and for every engineer or coding agent working on the project. This document is not working software and contains no measured benchmark.

---

## 0. How to use this document

### 0.1 Tags

| Tag | Meaning |
|---|---|
| **[DECISION]** | Confirmed by the owner. Must be preserved in implementation. Changing it requires an explicit owner decision recorded as an ADR. |
| **[DESIGN]** | Technical contract proposed by this blueprint. Implement unless a prototype proves it wrong; deviations need an ADR. |
| **[PROPOSED]** | A default chosen by the blueprint author because the owner's answers left a gap. Implement as a config-driven default; owner may change it without architectural impact. |
| **[TARGET]** | Performance, quality or cost target to be measured. Not an achieved result. |
| **[GATE]** | Must be resolved before the related feature ships to production. |
| **[TBD]** | No owner decision or measurement yet. Numeric limits live in configuration. |
| **[RISK-ACCEPTED]** | A known risk the owner explicitly chose to accept without mitigation work. Tracked in §20.3, not a release gate. |

### 0.2 Rules

- This document replaces v1.0 entirely. Where v1.0 and v2.0 disagree, v2.0 wins.
- Removed from the product and must not be reintroduced without an owner decision: Flutter client, Rust client core, Gmail REST API adapter, Microsoft Graph adapter, on-device model inference of any kind, LLM-based classification, hand-written rule-based classification/routing, serverless/accountless client mode, Google Workspace MCP integration, own mail hosting/MTA, chat product, CRM, general-purpose agent runtime, full calendar product.
- Endpoints, types and schemas in this document are implementation contract drafts, not tested code.
- Architectural deviations are recorded as ADRs (Architecture Decision Records) under `docs/adr/`. Owner decisions are never changed silently.
- No benchmark, price of a third party, or provider policy stated here may be quoted externally without re-verification at implementation time.
- The whole document is written in English. All code, identifiers, schema names and commit messages are English. User-facing strings are localized (English and Turkish from day one).

### 0.3 What changed from v1.0

| Area | v1.0 | v2.0 |
|---|---|---|
| Client stack | Flutter UI + Rust core via FFI | **One TypeScript/React codebase** for web, desktop and mobile; no Rust on the client |
| Shells | Flutter targets | Browser (PWA) + **Electron** (macOS/Windows/Linux) + **Capacitor** (iOS/Android) wrapping the same web app |
| Web client | Out of scope | **In MVP, first-priority surface** |
| Launch | 5 platforms simultaneously | **6 surfaces launched together**; build/QA priority Web → iOS → Android → macOS → Windows → Linux |
| Providers | Gmail API, Microsoft Graph, IMAP/SMTP, JMAP | **IMAP/SMTP and JMAP only**; Gmail, Workspace, Outlook.com and Microsoft 365 are reached over IMAP/SMTP |
| Sync topology | Server-side sync, body transient | **Kept**: all mail flows through the backend so classification is identical for every user and device |
| Client-side AI | None | **None** (reconfirmed): no inference, embedding or classification on the client |
| Classification | Rules fast-path + encoder + optional custom scorer | **One small open-weights decision model on the backend. No LLM. No hand-written routing rules.** |
| Account requirement | Official account mandatory; self-host own account | **Kept**: an account on a backend is always required. The only alternative to the official cloud is a self-hosted backend URL |
| Agent access | Own REST/MCP/webhooks | **Kept, and exclusive**: agents use only this product's MCP/REST. No Google MCP |
| AI automation | User-authorized auto-reply | **MVP: draft-only.** Auto-send is post-MVP with fixed template + recipient allowlist |
| New MVP features | — | Screener (default off), enterprise-ready tenancy schema and API (no UI) |
| Post-MVP | — | Daily brief, calendar awareness, auto-send, team UI, SSO/SCIM |
| Pricing | Free / Cloud $9.99 / AI Pro $19.99; 1/5/20 accounts | Free / **Pro ~$12** / **AI ~$25** / **Team per user** (post-MVP) |
| License | Client Apache-2.0, backend AGPL-3.0 | **One project-wide source-available license**: free for personal and internal business use, no commercial productization |
| Legal review | Hard gates on provider/legal review | Owner declined external legal opinion: provider-terms risks are **[RISK-ACCEPTED]** |
| Language | Turkish document | English document |

## Table of contents

1. Vision, positioning and scope
2. Commercial model
3. Product and user experience
4. Smart boxes and views
5. System architecture
6. Client architecture — one codebase, six surfaces
7. Provider integrations (IMAP/SMTP, JMAP)
8. Sync and message operations
9. Data model and retention
10. Decision Model Engine (classification)
11. AI Gateway and Context Engine
12. Automation and send safety
13. REST API, MCP and webhooks
14. Security, privacy and compliance
15. Self-hosting, licensing and distribution
16. Performance, capacity and cost
17. Testing and quality
18. Repository, CI/CD and engineering standard
19. Implementation plan and release gates
20. Decision log, open items and risks
21. References

---

## 1. Vision, positioning and scope

### 1.1 Product thesis

**[DECISION] Positioning:** *One fast, AI-native email client for all of your accounts — source-available, self-hostable, and an auditable gateway for AI agents.*

Email is a deliberate, formal, asynchronous medium. Subject, salutation, To/CC/BCC, threads, attachments, archive, working hours, the freedom not to answer immediately and universal interoperability are preserved. There are no chat bubbles, typing indicators, online presence or forced read receipts. The product gives humans and AI agents email capability; it does not take over their general-purpose work.

Why this position is defensible (from the December 2026 competitive research):

- Premium AI clients (Superhuman, Shortwave) support only Gmail and Microsoft 365 and exclude generic IMAP. Notion Mail shut down (22 Sep 2026); Zero/0.email pivoted to an assistant (Orchid). No mature product combines *all providers + AI + self-hosting + public source*.
- Platform owners (Gmail AI Inbox, Outlook Copilot) made summaries, drafting and prioritization free and default inside their own clients. Differentiation is therefore not "AI writes a summary" but: the same trustworthy triage across every account, user-owned data, explainable importance, and a policy-controlled agent gateway.
- Every commercially successful cross-platform client in the research (Superhuman, Shortwave, Missive, Front, Spark desktop) uses web technology for the UI because an email client must render HTML anyway.

### 1.2 Target users

| Persona | Core need | Success signal |
|---|---|---|
| Founder / entrepreneur | Several company and personal mailboxes, customers, critical service alerts | No missed important mail; short inbox scan time |
| Busy professional | Reliable search, reply, follow-up, scheduling | Fewer clicks; fast drafts and replies |
| Developer / agent user | Programmatic access, machine-readable email, events | Less integration work; low token usage |
| Privacy / self-hosting user | Data stays on own infrastructure; no vendor lock-in | Product fully usable without the official cloud |
| (Post-MVP) Team / organization | Shared mailboxes, delegation, admin policy, audit | Admin can onboard a domain and control AI/agent policy |

**[DECISION]** MVP targets individual professionals and founders. Teams and enterprises are post-MVP, but tenancy, authorization, audit and policy are designed for them from the first migration (§9.3).

**[DECISION] Market and language:** global, English-first. Turkish is a first-class second language from day one: UI localization, search tokenization and classification quality are release-gated for both languages.

### 1.3 MVP scope — [DECISION]

- **Six surfaces launched together:** Web, iOS, Android, macOS, Windows, Linux. Build and QA priority, if anything must be sequenced: Web → iOS → Android → macOS → Windows → Linux.
- **One client codebase** (TypeScript/React). No Swift, Kotlin, Java, C#, C++ or Dart feature code. Shells: browser, Electron, Capacitor.
- **Providers:** generic IMAP + SMTP submission, and JMAP Mail + submission. Gmail, Google Workspace, Outlook.com, Microsoft 365, iCloud, Yahoo, Fastmail and others are connected through these two protocol families using provider presets (§7).
- **Server-synced:** every connected mailbox is synchronized by a backend (official cloud or self-hosted). The client never connects to a mail provider directly.
- **Account required:** the user always signs in to a backend. The sign-in screen has a server address control (top right). Empty = official cloud. A custom address is remembered locally and all data and connections then go exclusively to that server.
- **Unified Inbox**, default landing view **Important**, virtual smart boxes, natural-language custom boxes, Screener (default off), local search, user-controlled offline cache, professional compose, snooze, scheduled send, follow-up / awaiting reply, command palette, keyboard-first UX.
- **Built-in free classification** on the backend, 24/7, including while all devices are off, with push delivery attempts.
- **AI features (MVP):** thread summary, reply draft, compose/rewrite, translate, AI search. All AI output is a draft or a read-only answer; nothing is sent automatically.
- **BYOK** (bring your own model API key) free on every plan; managed AI credits on the AI plan.
- **REST API, MCP server, webhooks** on every plan with plan-based rate limits.
- **Self-hosting** of the full backend with no feature or usage limits.
- **Enterprise-ready schema and API** (organization, team, role, shared-mailbox grants, policy, audit) present without UI.

### 1.4 Post-MVP roadmap (not MVP commitments)

| Horizon | Items |
|---|---|
| Post-MVP | Daily brief (morning/evening), calendar awareness (read availability, extract invitations, propose times), policy-bound auto-send (fixed template + recipient allowlist), team UI (shared inbox, assignment, internal comments), SSO/SCIM, admin console, Google Workspace organization onboarding (§7.4), Team plan |
| 5-year vision (2027–2031) | Agent-sender recognition and a separate agent mail lane, a delegated "proxy inbox" for the user's own agent, voice brief, enterprise policy engine (DLP, data region, per-tenant KMS), agent identity standards as they mature |

### 1.5 Out of scope — [DECISION]

Own mailbox/mail hosting, domain email sales, operating an SMTP MTA, a new mail protocol, chat/Slack-like product, CRM, project management, general-purpose agent runtime, web research or purchasing agents, full calendar product, any model inference on client devices, LLM-based classification, advertising, sale of user email data.

### 1.6 Success metrics — [TARGET]

Activation (account connected and first readable inbox), D7/D30 retention, Important false-negative rate, user override burden, time spent scanning the inbox, search and open p95, sync lag, crash-free sessions, paid conversion, churn, free-user variable cost, AI gross margin. Telemetry is opt-in and minimal; no mail content, subject or sender is collected. Any performance claim against competitors requires a reproducible benchmark on the same corpus and device; nothing is marketed as "faster than X" before it is measured.

---

## 2. Commercial model

### 2.1 Plans

| | Free | Pro | AI | Team (post-MVP) | Self-hosted |
|---|---:|---:|---:|---:|---:|
| Monthly price (USD) **[DECISION, approximate]** | 0 | ~12 | ~25 | per user, TBD | no fee |
| Annual discount **[PROPOSED]** | — | 20% | 20% | TBD | — |
| Connected mailboxes **[PROPOSED]** | 2 | unlimited personal (fair-use soft cap 20) | same as Pro | per seat + shared mailboxes | operator's choice |
| Managed backend, 24/7 sync | yes | yes | yes | yes | own backend |
| Built-in classification + push | yes | yes | yes | yes | yes |
| Natural-language smart boxes **[PROPOSED]** | 3 custom | unlimited | unlimited | unlimited + shared | unlimited |
| Screener, snooze, scheduled send, follow-up | yes | yes | yes | yes | yes |
| Local cache / offline / search | yes | yes | yes | yes | yes |
| BYOK AI **[DECISION]** | yes | yes | yes | policy-controlled | yes |
| Managed AI credits | no | no | monthly credits + top-ups | pooled, TBD | own AI provider |
| REST / MCP / webhooks **[DECISION]** | yes, low limits | yes, medium limits | yes, high limits | org limits | operator config |
| AI plan trial **[PROPOSED]** | — | — | 7 days | — | — |
| Shared mailboxes, roles, admin policy, audit UI, SSO/SCIM | — | — | — | yes | yes |

- **[DECISION]** The classifier is built in and free on every plan with identical model and quality. It is never a paid feature.
- **[PROPOSED] Value metric.** Because every user (including Free) is synchronized and classified by the backend, the real cost driver is the number of connected mailboxes (one long-lived provider connection plus classification volume per mailbox). Plans are therefore differentiated by mailbox count, custom smart box count, API/MCP limits and managed AI credits. The owner approved the price points; the entitlements above are author proposals and must be confirmed (§20.2).
- Aliases that are not separate mailboxes do not count as mailboxes. Device count is not limited.
- Exact prices are approximate until competitor pricing is re-verified on official pricing pages and store price tiers are chosen.

### 2.2 Billing contract — [DESIGN]

- The backend returns `entitlements`; a client's own claim never grants access. Plan changes are applied only from verified billing events plus reconciliation.
- Web is the primary purchase surface. Payment vendor for web/desktop is TBD. iOS StoreKit and Android Play Billing requirements are evaluated per region against current store policy; an external payment link is not assumed to be allowed everywhere.
- Credit ledger is append-only: reserve → settle or release. Per model/operation price estimate and hard budget; input/output/cache tokens metered separately. BYOK requests never consume credits.
- Monthly credit amount, conversion factor, top-up validity and refund policy are TBD. The trial is not unlimited inference; trial credits and abuse controls are TBD.
- When a subscription ends, no mail or source data is deleted. If connected mailboxes exceed the plan, the user picks which stay active; the others stop syncing after a grace period (TBD) but can still be disconnected or exported. Provider data is never touched.
- Billing webhooks: signature verification, unique event ID, redelivery tolerance, order reconciliation. Subscription state machine `trialing / active / past_due / canceled / expired`. Store purchases: restore and server-side receipt validation.
- Self-hosted builds use a local entitlement provider with everything unlocked and never call the official billing control plane.

---

## 3. Product and user experience

### 3.1 Design system — [DECISION] premium, minimal, keyboard-first

- Original design tokens and branding; competitor designs are not copied.
- One design system in the single codebase: light/dark/system, system contrast, type scaling, compact/comfortable density, 8-point spacing, one accent color, semantic colors.
- Lists are flat; mail content is highly legible; animations 100–200 ms and interruptible; reduced motion and reduced transparency honored.
- **Responsive layouts from one component tree:** desktop three panes (sidebar, message list, reader) with resize/collapse; tablet adaptive two panes; phone navigation stack with gesture-first interaction, large touch targets and a non-gesture alternative for every gesture.
- Accessibility is mandatory: screen readers (ARIA), focus order, full keyboard operability, RTL, IME composition, text selection, high contrast.
- Platform-appropriate shortcuts (Cmd on macOS, Ctrl elsewhere), user-remappable, with collision detection against browser and OS shortcuts on web.

### 3.2 Onboarding flow

1. **Sign-in screen with server address (top right).** Empty = official cloud. If the user enters an address: HTTPS required, certificate validated, capability/version handshake (`GET /v1/capabilities`), instance identity shown. The address is cached locally and reused until changed.
2. **Create account / sign in** on that backend (OIDC or the backend's built-in auth; passkeys evaluated). There is no accountless or serverless mode.
3. **Connect a mailbox:** pick a provider preset or "Other (IMAP/JMAP)". Guided credential flow per preset (§7.3), plain-language explanation of what the backend stores and what it does not.
4. **First usable inbox:** newest page loads without blocking; metadata and classification results stream in; progress of history coverage visible; offline cache scope and notification permission asked in context.
5. **Important and All Inbox** introduced; first category explanation; VIP senders; pending classification is always visible, never silently hidden.
6. **Optional AI setup:** BYOK key or AI plan trial, with data-transfer consent. Nothing sends automatically.

### 3.3 Screens and acceptance criteria

| ID | Screen / feature | MVP acceptance criterion |
|---|---|---|
| UX-01 | Important + Unified Inbox | Important mail from all active mailboxes; account filter; pending/needs-review surface; unread counter; "Why important?" on every item |
| UX-02 | All Inbox and provider folders | Correct list against provider state; mailbox identity visible; virtual vs physical clearly distinguished |
| UX-03 | Reader | Thread view; real sender and Reply-To; sandboxed HTML and plain text; attachments; headers/source view; remote images blocked by default |
| UX-04 | Compose | To/CC/BCC, subject, Reply / Reply all / Forward, rich and plain text, signature and alias, attachments, drafts, offline pending send |
| UX-05 | Search | Local full-text; date, from/to, subject, attachment, account, folder, unread filters; local results first; coverage indicator; server-side provider search fallback |
| UX-06 | Command palette | Switch account, search, compose, archive, snooze, filter, navigate; shortcut remapping |
| UX-07 | Smart boxes | Create from natural language; preview on existing mail; explanation; correction; drag reorder |
| UX-08 | Action Required / Awaiting Reply | Date filter; false positives correctable in one action |
| UX-09 | Scheduled / Snoozed | Capability-aware; state and cancel visible |
| UX-10 | Screener | Default off. When on, first-time senders wait in a Screener view for allow/deny; nothing is deleted or moved at the provider |
| UX-11 | Contacts / Attachment explorer | Locally searchable correspondent history and attachment metadata; no attachment copies on the server |
| UX-12 | Settings | Server address, accounts, offline cache scope, notifications, working hours, signatures, AI/BYOK, agent access, privacy, plan, export/delete |
| UX-13 | Connection / sync health | Offline state, last successful sync, pending operations, reconnect, provider outage, retry, human-readable errors |
| UX-14 | AI panel | Summary, draft, rewrite, translate, AI search with sources; model selection; credit indicator; preview then apply |
| UX-15 | Developer settings | Tokens and scopes, MCP connection instructions, webhook secret rotation, delivery log, revoke |
| UX-16 | Approval queue | Pending agent or automation actions that need the user's confirmation (send, new recipient, destructive change) with exact content preview |

### 3.4 Workflows

- Opening a message renders from local cache; mark-read follows user preference. If the body is not cached: skeleton, then fetch through the backend. Opening never waits for a full sync.
- Archive, delete, move, star and read are optimistic; undo cancels the pending action. **Undo Send** is a pre-submission delay (5–30 s, configurable), not a recall after the provider accepted the message.
- Batch actions are split per mailbox, respect provider limits and show partial success. Lists are virtualized with cursor pagination.
- Rich compose: sanitized paste, signature separation, inline images by CID, Unicode, provider-specific size limits, drafts auto-saved to the provider where possible, Reply-All preview, external-domain warning, BCC leak prevention.
- Follow-up: a sent message can be `awaiting_reply`; a matching reply closes it; uncertain thread matches are shown as uncertain. Working hours affect only notification and send timing.
- One-click unsubscribe is offered only when RFC 8058 headers and a safe HTTPS POST target exist; never for suspected spam/phishing.
- Tracking pixels are blocked by default. Remote content loads only on user action and then through the backend image proxy (§6.5). External links open in the system browser after an explicit action.
- Screener: allow/deny is a per-user sender decision stored as a user override (§10.5); it never deletes mail and never changes provider folders.

---

## 4. Smart boxes and views

### 4.1 Physical mailbox ≠ virtual box — [DECISION]

Classification never changes provider folders, labels or flags. Virtual boxes are views computed from `decision model outputs + user overrides + query filters`. A message can appear in several virtual boxes and is never copied. Real provider mutations (archive, move, delete) happen only on explicit user action or an explicitly approved automation. Counts and pagination use a consistent snapshot. Mail outside the provider inbox does not fall back into Important.

| Group | Boxes |
|---|---|
| Focus | **Important (default)**, Action Required, Awaiting Reply, All Inbox, Unread / Starred (optional), Screener (when enabled) |
| Smart | Personal, Business, Finance & Invoices, Orders & Deliveries, Security & Accounts, Travel & Reservations, Automated Notifications, Newsletters, Promotions, Social |
| Library | Attachments, Contacts / Company history, Custom Boxes |
| System | Sent, Drafts, Scheduled, Snoozed, Archive, Spam/Junk, Trash, provider-specific folders |

Users can hide, reorder and rename boxes. Spam and Trash are excluded from Important by default. Boxes filter; they never delete.

### 4.2 Taxonomy (answered by the decision model, §10)

Category (multi-label, independent scores), sender type (human / automated / mixed / unknown), marketing and newsletter flags, financial / transactional / security / incident flags, `action_required`, `reply_expected`, urgency, `deadline_present`, `phishing_suspected`, importance (`important / not_important / needs_review`), confidence, provenance (`model` or `user_override`). A security notification is not important merely because it is in the security category; an invoice near its due date, a direct customer question, a critical incident or a genuine security event can be.

### 4.3 Importance policy — [DESIGN]

1. The decision model answers the importance task for every new message using the message plus per-user context facts (§10.4). There is no rule engine in front of or behind the model.
2. Calibrated thresholds map scores to `important`, `not_important`, `needs_review`, or `pending` (model not yet run). Uncertain human-written mail goes to Important or needs-review, never silently out of sight. All Inbox is always one step away.
3. **User overrides are final** and are not classification rules: VIP / always important, never important, Screener allow/deny, per-message correction. The newest explicit override wins.
4. "Why important?" shows short reason codes derived from the model's task outputs (for example `direct_question`, `payment_deadline`, `security_alert`, `vip_sender`). Uncertain inferences are never presented as certain.
5. Corrections apply immediately and only to that user. User mail is never used to train a global model. Overrides survive model upgrades.
6. A "possibly missed" safety net lists messages scored just below the Important threshold for the last days so false negatives can be found quickly.

### 4.4 Custom smart boxes — [DECISION] natural language, free, no LLM

A custom box is defined by a natural-language label description that the decision model scores as an additional task, optionally combined with plain query filters chosen in the UI (mailbox, date range, sender/domain, has attachment, unread). Query filters are ordinary list filters, not classification rules.

```json
{
  "name": "Customer invoices awaiting payment",
  "version": 1,
  "semantic": [
    {"label": "a customer asks for payment or sends an invoice that must be paid", "min_score": 0.8}
  ],
  "filters": {"all": [
    {"field": "received_at", "op": "last_days", "value": 30},
    {"field": "account_id", "op": "in", "value": ["acc_01"]}
  ]},
  "sort": [{"field": "received_at", "direction": "desc"}],
  "action": "view_only"
}
```

- Thresholds are examples; real values come from calibration. Preview on existing mail and explicit confirmation before a box is saved.
- The product never promises to understand every free-form sentence; unsupported or ambiguous descriptions lead to a clarification step with examples.
- Filter AST is allowlisted and type-validated, with tenant isolation and limits on nesting and predicate count. No arbitrary SQL, no user-supplied regex, no code execution.
- Semantic scores are cached by `box_id + box_version + model_version + message_revision`. Editing a box rescores only affected data at low priority; partial coverage is shown.
- `view_only` is the only action a box can have. Outbound automation is a separate policy system (§12).

---

## 5. System architecture

### 5.1 Core model — [DECISION]

- **Provider is the source of truth.** The user's IMAP/JMAP provider holds the real mailbox and performs transport. The product sells no mailbox, address or MTA.
- **Backend is the single sync hub.** It holds provider credentials, keeps long-lived provider connections, pulls and pushes changes, transiently processes message content, runs the decision model, stores metadata and classification, delivers push, hosts the AI gateway, the agent API and billing. Because every message passes through the backend, classification is standardized: every user, plan and device gets the same model and the same result.
- **Client is a server-synced, offline-capable cache.** It talks only to the backend (HTTPS + WebSocket). It keeps a local database for instant UI and offline reading, an outbox for offline actions, and performs no model inference and no provider connections.
- **Self-hosted** is the same backend and the same client pointed at a custom server address. The official cloud being unavailable must not affect a self-hosted instance.
- **Mail bodies are not replicated persistently on the backend** (§9.1). Metadata and classification outputs are persistent.

### 5.2 Why server-side sync (recorded trade-off)

| For (decisive) | Against (accepted cost) |
|---|---|
| Identical, free classification for everyone, 24/7, devices off | Backend stores full-mailbox credentials for every user — highest-value security target (§14) |
| Zero inference and zero provider-protocol load on clients (owner requirement) | Free-tier cost: one or more long-lived provider connections per mailbox (§16) |
| Web client is possible (browsers cannot open IMAP/SMTP sockets) | "Sign in with Google/Microsoft" requires the publisher's own OAuth registration and, for Google, verification (§7.3) |
| One sync implementation (Rust) instead of one per client platform | Privacy narrative is "transient processing", not end-to-end encryption |
| Agents, webhooks and push work while clients are offline | Operator outage stops sync for cloud users; self-hosting is the answer |

### 5.3 Architecture diagram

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

### 5.4 Technology selection

| Layer | Selection and reason | Status |
|---|---|---|
| Client language/UI | TypeScript (strict) + React; one adaptive component tree | **[DECISION]** |
| Client build | Vite; code-split per route; tree-shaken design system | [DESIGN] |
| Desktop shell | Electron (bundled Chromium gives identical rendering on macOS, Windows, Linux) | **[DECISION]** |
| Mobile shell | Capacitor (system WebView + maintained plugins; no hand-written Swift/Kotlin feature code) | [DESIGN], P0 gate |
| Client DB | SQLite compiled to WASM with FTS5, in a dedicated Worker, persisted to OPFS; behind a `LocalStore` interface | [DESIGN], P0 gate |
| HTML rendering | Sandboxed iframe + DOMPurify on the client, after server-side sanitization | [DESIGN], P0 gate |
| Composer | ProseMirror-based rich text editor (TipTap) as first candidate; Lexical as alternative | P0 gate |
| Backend | Rust stable + Axum + Tokio; modular monolith with separate `api` and `worker` processes | [DESIGN] |
| Metadata DB | PostgreSQL with SQLx (or equivalent), transactions, row-level security | [DESIGN] |
| Jobs/events | PostgreSQL durable outbox and leased jobs first; a broker only if measurements demand it | [DESIGN] |
| Mail protocols | Rust IMAP/SMTP/JMAP/MIME crates with permissive licenses (candidates: `imap-codec`/`imap-next` or `async-imap`, `mail-parser`, `mail-send`, `jmap-client`) | Candidates; license and maintenance check at P0 |
| Decision model runtime | ONNX Runtime in-process or an isolated model-serving sidecar (Python `gliner2` or equivalent) | P0 benchmark gate |
| Auth | OIDC/OAuth 2.1 with PKCE, short-lived access tokens, rotating refresh tokens, passkeys evaluated | [DESIGN] |
| Transport | HTTPS JSON (OpenAPI), WebSocket invalidation, Web Push (VAPID), APNs, FCM, signed webhooks | [DESIGN] |
| Deploy | OCI images, Docker Compose for self-hosting; official cloud scales the same images horizontally | [DESIGN] |
| Hosting region | Official cloud starts in a single EU region | [PROPOSED] |

### 5.5 Backend module boundaries

- `domain`: canonical IDs, mail/thread model, commands, capabilities; no HTTP or DB dependency.
- `mime`: parser, canonicalization, HTML sanitizer (server pass), text extraction, quote/signature segmentation, attachment descriptors.
- `provider-core`: `ProviderAdapter` trait, typed errors, capability model.
- `provider-imap`, `provider-jmap`: protocol adapters; `provider-presets`: per-provider configuration and quirks (§7.2).
- `connection-manager`: long-lived connections, IDLE/poll scheduling, per-account limits, reconnect/backoff.
- `provider-sync`: cursors, leases, reconciliation, backfill.
- `decision-engine`: state serialization, task registry, model client, calibration, versioning.
- `events`: transactional outbox, dispatcher, WebSocket, push, webhook delivery.
- `ai-gateway`: routing, BYOK secrets, policy, budgeting, structured output.
- `agent-api`: REST/MCP façade, scopes, approvals, webhook management.
- `tenancy`: organizations, teams, memberships, roles, grants, policy evaluation.
- `billing`: ledger, purchase events, entitlements, quotas.
- `server-api`: auth, validation, pagination, OpenAPI.

### 5.6 Deployment topology

Load balancer/TLS → stateless `api` processes; `worker` processes (connection manager, sync, decision engine client, events, AI); PostgreSQL; optional Redis for caching/rate limiting only (never a source of truth). The decision model runs as a warm pool; message bodies exist only in process memory; jobs carry IDs and pointers only. Connection-manager workers own account leases with fencing epochs so two workers never drive the same mailbox. Priority lanes: incoming/interactive > catch-up > history backfill and custom-box rescoring. Sharding and partitioning are decided only from measurements.

---

## 6. Client architecture — one codebase, six surfaces

### 6.1 Principle — [DECISION]

There is exactly one client codebase. Every feature, screen, state machine and test is written once in TypeScript/React. The three shells contain configuration, packaging and thin adapters only. Any hand-written native code (Swift, Kotlin, Java, C#, C++) requires an owner-approved ADR; the default answer is no.

```mermaid
flowchart LR
  subgraph APP[apps/client - single TypeScript/React codebase]
    UI[UI: screens, design system,<br/>command palette, shortcuts]
    Q[Query + state layer]
    SE[Sync engine: snapshot, delta,<br/>outbox, optimistic projection]
    RD[Reader: sandboxed iframe + sanitizer]
    CP[Composer]
    LS{{LocalStore interface}}
    PA{{PlatformAdapter interface}}
  end
  UI --> Q --> SE
  Q --> LS
  SE --> LS
  UI --> PA
  LS --> SQL[(SQLite WASM + FTS5<br/>Worker + OPFS)]
  PA --> W[Web adapter: Service Worker,<br/>Web Push, WebCrypto, File System Access]
  PA --> E[Electron adapter: safeStorage, tray,<br/>auto-update, OS notifications, deep links]
  PA --> M[Capacitor adapter: APNs/FCM, Keychain/Keystore,<br/>share sheet, biometrics, haptics]
  SE <-->|HTTPS + WSS| API[Backend /v1]
```

### 6.2 Surface matrix

| Surface | Shell | Local DB | Secret storage | Push / wake | Update channel |
|---|---|---|---|---|---|
| Web | Browser, installable PWA | SQLite WASM on OPFS | Non-extractable WebCrypto key in IndexedDB | Web Push (VAPID) + WebSocket | Service worker versioned assets |
| macOS / Windows / Linux | Electron (bundled, not remote-loaded) | Same WASM path (default) | Electron `safeStorage` (Keychain / DPAPI / libsecret) | WebSocket + OS notifications; background tray process | Signed auto-update with rollback |
| iOS / Android | Capacitor | Same WASM path if the P0 gate passes; otherwise a maintained native SQLite plugin behind `LocalStore` | Keychain / Keystore plugin | APNs / FCM plugin | App Store / Play staged rollout |

### 6.3 Client rules — [DESIGN]

- **No inference on the client.** No embeddings, no classifiers, no local LLM, no WASM models.
- **No provider connections from the client.** All provider traffic goes through the backend.
- The UI thread never parses MIME, scans the database or decodes large JSON. Database access, sync application and search run in Workers; the UI receives paged DTOs and change streams.
- `LocalStore` and `PlatformAdapter` are the only places where surface differences may exist. Feature code may not branch on platform except through capability flags exposed by these interfaces.
- Electron: `contextIsolation` on, `sandbox` on, `nodeIntegration` off, strict IPC allowlist, no remote code, navigation locked to the app origin.
- Capacitor: the app bundle is shipped inside the binary (no remote loading); only maintained official/community plugins; WebView navigation locked.
- Web: strict Content Security Policy. `connect-src` must allow the configured backend origin; when a custom server address is used, the official web app connects cross-origin (backend CORS allowlist, §15.3) or the user opens the web client served by their own backend.
- Shortcuts, command palette, focus management and list virtualization are implemented once and must hit the frame budget on every surface (§16.1).

### 6.4 Local storage and offline

- SQLite WASM with FTS5 in a dedicated Worker. Web uses the OPFS-backed VFS; the app requests persistent storage and shows actual quota. Browsers can evict storage: the cache is always rebuildable from the backend, and the UI states this.
- **Offline cache scope** is user-controlled: 7 / 30 / 90 / 365 days or full, per mailbox. Default is conservative on web and mobile **[PROPOSED: 30 days web/mobile, 90 days desktop]**. Narrowing the scope purges local data only.
- Bodies and attachments are encrypted at rest with a key held in the surface's secret storage. On web this protects against casual disk access, not against a compromised browser profile; the UI says so. FTS index protection is part of the P0 storage gate (§19).
- Changing the server address creates a separate encrypted local profile namespaced by backend instance ID. Data from one instance is never sent to another.
- Sign-out default: delete the local cache. "Keep locked offline archive" is a separate explicit option.

### 6.5 HTML mail rendering — [DESIGN, GATE]

1. Backend `mime` module sanitizes and canonicalizes HTML (first pass) and rewrites remote resource URLs to inert placeholders.
2. Client sanitizes again with DOMPurify (defense in depth) and renders inside an `iframe` with `sandbox` (no scripts, no forms, no top navigation, no popups) and a restrictive CSP.
3. Remote images are blocked by default. When the user allows them, they load through a **backend image proxy** (hides the user's IP and user agent, strips cookies, enforces size/type limits, no persistent cache of mail-derived content).
4. Quoted history is collapsed and rendered separately from the editable composer area so very large quoted threads never degrade typing performance.
5. Bounded HTML size, bounded nesting, fuzzed sanitizer, golden corpus of real-world newsletters and transactional mail with visual regression tests on all six surfaces.

### 6.6 Notifications

Web Push, APNs and FCM carry an opaque event ID and notification type by default. Sender and subject on the lock screen are opt-in. A notification is a wake-up hint; the client always reconciles by delta on open. Delivery is never guaranteed (force-quit, focus modes, OS limits).

---

## 7. Provider integrations (IMAP/SMTP and JMAP)

### 7.1 Canonical contract

```rust
// Draft interface; error and type definitions are completed during implementation.
trait ProviderAdapter {
    async fn capabilities(&self, account: AccountRef) -> Result<Capabilities>;
    async fn bootstrap(&self, account: AccountRef, page: Option<OpaqueCursor>) -> Result<SnapshotPage>;
    async fn changes(&self, account: AccountRef, cursor: OpaqueCursor) -> Result<ChangePage>;
    async fn fetch_message(&self, message: ProviderRef, fields: FetchFields) -> Result<MessagePayload>;
    async fn search(&self, account: AccountRef, query: ProviderQuery) -> Result<SearchPage>;
    async fn apply(&self, command: ProviderCommand) -> Result<CommandOutcome>;
    async fn submit(&self, draft: ProviderDraftRef, key: OperationId) -> Result<SubmissionOutcome>;
}
```

Capabilities: labels vs folders, native thread IDs, delta support (CONDSTORE/QRESYNC, JMAP state), server search, push (IDLE, JMAP EventSource), drafts, native scheduled send, send-as, shared mailboxes, MOVE/UIDPLUS, attachment size limit, archive semantics, sent-copy behavior, auth methods. The UI and automation never pretend an unsupported capability exists. Provider IDs are opaque; an email address is never a primary key. Error taxonomy: `unauthorized`, `permission_denied`, `rate_limited`, `cursor_invalid`, `not_found`, `conflict`, `transient`, `unsupported`, `ambiguous_submission`, `permanent`.

### 7.2 Provider presets — [DECISION] only IMAP/SMTP and JMAP

No Gmail REST API and no Microsoft Graph adapter exist in this product.

| Preset | Protocol | Auth in MVP | Notes |
|---|---|---|---|
| Gmail (personal) | IMAP + SMTP | App password (guided setup) | Uses Gmail IMAP extensions (`X-GM-MSGID`, `X-GM-THRID`, `X-GM-LABELS`) for stable IDs, native threads and labels; "All Mail" semantics; per-account connection limit |
| Google Workspace | IMAP + SMTP | App password where the admin allows it; organization-owned OAuth client post-MVP (§7.4) | Admin may disable IMAP or app passwords |
| Outlook.com / Hotmail | IMAP + SMTP | OAuth 2.0 (XOAUTH2) only | Password sign-in for IMAP/SMTP is switched off by Microsoft |
| Microsoft 365 (work/school) | IMAP + SMTP | OAuth 2.0 (XOAUTH2) only | Tenant may require admin consent; IMAP and SMTP AUTH can be disabled per tenant or mailbox |
| iCloud Mail, Yahoo Mail | IMAP + SMTP | App-specific password | Standard IMAP |
| Fastmail | JMAP (preferred) or IMAP | API token / OAuth as offered by provider | Native scheduled send via JMAP submission where available |
| Stalwart, Thundermail, other JMAP | JMAP | Per server | Stalwart is also the CI reference server |
| Other | IMAP + SMTP or JMAP | Password / app password / provider OAuth where supported | Manual host, port and security settings with autodiscovery |

### 7.3 Authentication reality — [GATE] per preset

- **Gmail and Workspace over IMAP with OAuth** require the scope `https://mail.google.com/`, which Google classifies as *restricted*. A publicly distributed app using it must pass Google OAuth verification, and because this product accesses the data through a server it must also pass the annual third-party security assessment (CASA). Unverified clients are capped and show a warning screen.
- **[DECISION] MVP does not pursue Google verification.** Gmail mailboxes are connected with an **app password** (the Google account needs 2-Step Verification; not available under Advanced Protection; Workspace admins can block it). The connect flow is a guided, step-by-step screen. Google describes app passwords as not recommended; continued availability is a tracked risk (§20.3).
- **Optional later track (owner decision required):** obtain a verified public Google OAuth client for one-click "Sign in with Google". This needs a legal entity, verified domain, privacy policy, scope justification, demo video and yearly CASA.
- **Microsoft accounts** have no password option. An Entra ID multi-tenant app registration with delegated permissions `IMAP.AccessAsUser.All`, `SMTP.Send`, `offline_access` is required (free). Personal accounts can consent without publisher verification; work/school tenants generally require a verified publisher or tenant admin consent. **[GATE]** Microsoft presets ship only when the registration exists and live sign-in is verified. Clear errors for admin-consent required, IMAP disabled and SMTP AUTH disabled.
- **Consequence of no Graph adapter [RISK-ACCEPTED]:** a Microsoft 365 tenant that disables SMTP AUTH cannot send through this product. The capability is reported as `send: unavailable` with an explanation for the user's admin.
- OAuth flows always use the system browser, PKCE (S256), state and nonce, exact redirect URIs, refresh single-flight and a reconnect flow.
- Passwords and app passwords are full-mailbox credentials. They are accepted only over TLS, never logged, stored only in the credential vault (§14.2), and the UI explains this before the user submits them.

### 7.4 Google Workspace as first enterprise target — [DECISION] post-MVP path

Because the product uses only IMAP/SMTP and holds no verified Google OAuth client, organization onboarding for Workspace uses credentials owned by the customer organization:

1. **Organization-owned OAuth client (bring your own client):** the Workspace admin creates an OAuth client of type *Internal* in their own Google Cloud project and enters client ID and secret in the organization settings. Internal clients are limited to that organization's users and need no Google verification. Members then use "Sign in with Google" for IMAP/SMTP XOAUTH2.
2. **Admin-provisioned mailboxes** via a service account with domain-wide delegation for IMAP XOAUTH2 — to be validated in a spike before it is promised.

The tenancy model (§9.3) stores OAuth client configuration at organization scope from the first migration so this needs no schema change.

### 7.5 IMAP + SMTP adapter

- TLS only: IMAPS 993 or STARTTLS; SMTP submission 587 STARTTLS or 465 implicit TLS. No plaintext fallback. Port 25 relay is never used.
- `CAPABILITY`, `LIST` with special-use, `SELECT`, UID / UIDVALIDITY, CONDSTORE/QRESYNC when available, `UID FETCH`, flags, expunge handling with tombstones. Sequence numbers are never persistent IDs. ID key `(account, mailbox, uidvalidity, uid)`; Gmail additionally keyed by `X-GM-MSGID`. A UIDVALIDITY change triggers a scoped re-map of that folder and a review of pending optimistic actions. RFC Message-ID is not assumed unique.
- IDLE on INBOX (and a bounded set of folders) per connection; reconnect with backoff; polling scheduler for the rest. Latency is provider-dependent and is shown honestly. Legacy IMAP4rev1 servers are tested.
- `MOVE`/`UIDPLUS` when present; otherwise copy + safe delete only with correct UID mapping; never a global `EXPUNGE`. Archive-folder mapping is chosen per preset or by the user.
- SMTP: SMTPUTF8/8BITMIME/SIZE capabilities; stable Message-ID; envelope vs header separation (BCC). No final reply after `DATA` = `ambiguous_submission`: reconcile against Sent by Message-ID, never blind-retry. Append to Sent exactly once when the provider does not do it automatically.
- Drafts are persisted with IMAP `APPEND` to the Drafts folder so scheduled send can work while devices are off (§8.5).
- Search fallback via IMAP `SEARCH` / Gmail `X-GM-RAW` where available.
- SSRF and egress control on every user-supplied host (§14.1).

### 7.6 JMAP adapter

- Session discovery over HTTPS/well-known or manual; discovered URLs pass the SSRF guard. Capabilities `urn:ietf:params:jmap:mail` and `submission`.
- `Email/query`, `Email/get`, `Mailbox/get`, `Thread/get`, `Email/changes`, `Email/queryChanges` as supported; state strings are opaque. `cannotCalculateChanges` triggers a controlled snapshot. Batch limits (`maxCallsInRequest`, `maxObjectsInGet`) and upload limits are respected.
- Push via EventSource (or advertised transport) as a wake-up only. `Email/set` and `EmailSubmission/set` with `ifInState` conflict handling. Blobs are streamed, never stored.
- If submission is not offered, the user is asked for SMTP settings or sending is reported as unavailable.

---

## 8. Sync and message operations

### 8.1 Two sync planes

**Provider → backend:** opaque provider cursor, snapshot generation, account-level lease.
**Backend → client:** the product's own monotonic per-account change sequence. Provider cursors are never exposed to clients. Bodies are never included in delta events; the client fetches bodies and attachments separately according to its offline scope.

```mermaid
sequenceDiagram
  participant P as Mail provider
  participant W as Sync worker
  participant D as Metadata DB
  participant M as Decision model
  participant E as Event dispatcher
  participant C as Client
  P->>W: Change hint (IDLE / EventSource / poll)
  W->>P: Delta using cursor
  W->>D: Upsert metadata + pending classification + durable job
  W->>D: Commit cursor + change events (one transaction)
  W->>P: Fetch minimal body transiently
  W->>M: Serialized state (features + clean text) in memory
  M->>D: Versioned classification + change event
  E->>C: Invalidation (WebSocket) / push
  C->>D: via API - changes after local cursor
  C->>P: via API - on-demand body stream
  Note over C: Apply page in one local SQLite transaction, then update UI
```

"via API" means the client never reaches the database or the provider directly; the API gateway applies policy on every request.

### 8.2 Initial sync

- On connect: mailbox enumeration and snapshot watermark; newest inbox pages first (50–100 metadata rows); bodies only for visible/prefetch items and the chosen offline scope. The first usable inbox never waits for the full archive or for classification.
- Staged history backfill: recent → starred/flagged → user-selected history; full archive optional with Wi-Fi/charging/storage warnings on mobile. Pause, resume, progress and cancel.
- Catch-up classification jobs are low priority; new mail always has low latency.
- Changes arriving during the snapshot are replayed after the watermark. Interrupted bootstrap resumes from a checkpoint and is duplicate-safe. A client older than the tombstone retention window receives `reset_required` and takes a fresh snapshot.

### 8.3 Real-time, reconciliation and idempotency

- Notification payloads are hints, never the source of truth. Duplicate, out-of-order and lost events are normal.
- Job record `{tenant, account, cursor_hint, attempt, not_before, priority, lease_until}`; per-account coalescing; states `ready / running / retry / done / dead`; jittered exponential backoff; provider `Retry-After` respected. Dead-letter rows hold only IDs and redacted errors. Retries re-fetch the body; a body is never written to a queue.
- Cursor advance is atomic with the metadata and event commit. Classification commits separately and only if `message_revision` and `model_version` still match; stale results are discarded.
- Per-account `change_seq` is monotonic. Gaps are allowed; the client applies each returned page atomically and follows `next_cursor` (never assumes +1). Cursors are opaque, signed and bound to tenant and account. Duplicate event IDs are ignored.
- Periodic and on-reconnect reconciliation. A stale cursor or lost history triggers a scoped resync that preserves local pending actions. During a provider outage the client shows the last-sync banner and keeps offline actions in its outbox.

### 8.4 Offline commands, optimistic state, conflicts

```text
local_action CREATED → QUEUED → IN_FLIGHT → ACCEPTED → RECONCILED
                                ↘ RETRY_WAIT → QUEUED
                                ↘ CONFLICT / FAILED / UNKNOWN_OUTCOME
```

1. The UI creates an action (stable UUID, account, message ref, intended state, base revision) and commits outbox + optimistic projection in one local transaction. The UI never waits.
2. Online, actions are sent in per-account order. The backend uses an idempotency key per tenant/account plus payload digest; same key with a different payload returns `409`.
3. API acceptance and provider confirmation are separate states. Commands that need body or attachment bytes use a provider draft pointer or a client-held payload; bodies are not spooled persistently on the backend.
4. A reconciled provider snapshot replaces the local base and the pending overlay is recomputed. Failed actions roll back visibly with a retry option. Desired-state semantics (`set_read=true`), not toggles.
5. Two devices: server version with per-field merge; read/star = last accepted explicit intent; move/delete conflicts resolve to provider truth plus tombstone; draft conflicts keep both versions and ask. No silent body overwrite. Agent and human mutations use the same pipeline.

### 8.5 Sending, scheduled send, snooze

- Offline compose: encrypted local draft. Online: synced to the provider's Drafts (IMAP `APPEND` or JMAP `Email/set`). The backend keeps only a draft reference and a due time.
- Scheduled send while devices are off is possible only after the provider draft exists; until then the UI shows `waiting_for_sync`. At the due time the backend fetches the draft transiently and submits it, or uses native scheduled submission where the provider offers it.
- Send states: `local_draft → provider_draft → scheduled / pending_undo → submitting → accepted → sent_reconciled`; failures `retryable / permanent / unknown_outcome`. Exactly-once delivery cannot be guaranteed for SMTP; ambiguous submissions are reconciled against Sent and never blindly retried.
- A provider draft changed externally before a scheduled send pauses the send and notifies the user. Cancel is an atomic claim before submission starts. Downgrade, credential revocation or disconnect cancels scheduled and automation jobs.
- Snooze is virtual metadata (`snoozed_until`); the provider inbox is not changed. When due, the message returns to the virtual view and a push is attempted.

### 8.6 Cache, search, threading, attachments

- Local full-text search over normalized subject, body text and participants with FTS5; Turkish casing and diacritics (ı/İ, ş, ğ, ç, ö, ü) and CJK tokenization are release-tested; tokenizer choice is an ADR.
- Local results first. Missing date ranges or mailboxes are completed by server-side provider search. Every result set states its coverage.
- **AI search** uses local lexical candidates + provider search + transient server-side reranking at request time. There are **no persistent server-side embeddings or vector indexes** and no client-side embeddings. Full semantic coverage of the entire archive is not promised.
- Threading: provider thread ID first (Gmail `X-GM-THRID`, JMAP `threadId`), then `References` / `In-Reply-To` / `Message-ID`; normalized subject only as a low-confidence fallback. Threads are never merged across accounts.
- Attachments stream provider → backend → client through short-lived, scope-bound URLs; sanitized filenames; declared vs sniffed MIME check; size limits; sandboxed preview; no auto-open of executables; decompression-bomb limits.

---

## 9. Data model and retention

### 9.1 Data ownership and retention matrix — [DECISION]

The backend processes mail content transiently; only metadata and classification outputs are persistent. Message bodies, raw MIME, attachments, AI prompts/responses and full-body embeddings are never written to backend disk, persistent queues, logs, backups or third-party observability. This does not automatically make content-derived fields (subject, snippet) harmless: they are minimized and encrypted.

| Data | Provider | Backend | Client |
|---|---|---|---|
| Raw MIME / body | Source of truth | Transient RAM/stream only | Selected offline scope, encrypted |
| Attachments | Source of truth | Transient stream only | On user download or offline scope, encrypted |
| IDs, folder/flags, timestamps | Source of truth | Required metadata | Cache |
| From / To / Subject | Source of truth | Minimum necessary, field-encrypted, access-controlled | Cache + FTS |
| Snippet, quotes, extracted body text | Source or derived | Not persisted by default | Cache + FTS |
| Category, scores, task outputs, reason codes | — | Persistent derived metadata | Cache |
| Full-text / vector embeddings, AI summaries | — | **Never persisted** | Optional summary cache only |
| Custom box text, automation policy | — | User-saved configuration | Cache |
| Provider credentials (password, app password, OAuth tokens), BYOK keys | Provider-issued | Envelope-encrypted vault | Never stored on the client |
| Device/push tokens, agent grants, audit | — | Minimized and protected | UI state only |
| Billing ledger | — | Statutory retention | Receipt cache |

Limits of RAM-only processing: swap, core dumps, APM and request tracing of bodies are disabled; bounded buffers and timeouts; best-effort zeroization (no absolute guarantee). If spilling would be required, stream or use a provider draft instead. Backups contain only permitted metadata, encrypted secrets and billing; a restore re-applies deletion tombstones and revocations.

### 9.2 Retention defaults — [PROPOSED], configuration-driven

Event replay 7–30 days; redacted logs 7–30 days; audit 90 days (longer for organizations by policy); backups 30 days; deletion completed within 30 days subject to legal exceptions. Disconnecting a mailbox revokes credentials, cancels jobs, deletes its metadata and classification, and removes related webhook/agent access. Account deletion and export are tested end to end.

### 9.3 Tenancy model — enterprise-ready from the first migration — [DECISION]

MVP has no team UI, but the schema, authorization layer and API are multi-tenant and organization-aware from day one. An individual user is the sole member of an automatically created *personal organization*, so there is exactly one code path.

```mermaid
erDiagram
  ORGANIZATION ||--o{ TEAM : has
  ORGANIZATION ||--o{ MEMBERSHIP : has
  USER ||--o{ MEMBERSHIP : holds
  TEAM ||--o{ TEAM_MEMBER : has
  MEMBERSHIP ||--o{ TEAM_MEMBER : joins
  ORGANIZATION ||--o{ MAILBOX_ACCOUNT : owns
  MAILBOX_ACCOUNT ||--o{ MAILBOX_GRANT : shared_via
  MEMBERSHIP ||--o{ MAILBOX_GRANT : receives
  TEAM ||--o{ MAILBOX_GRANT : receives
  ORGANIZATION ||--o{ POLICY : enforces
  ORGANIZATION ||--o{ AUDIT_EVENT : records
  ORGANIZATION ||--o{ IDP_CONFIG : configures
  MAILBOX_ACCOUNT ||--o{ MESSAGE : contains
  MESSAGE ||--o{ ASSIGNMENT : may_have
  MESSAGE ||--o{ INTERNAL_COMMENT : may_have
```

| Concept | Contract |
|---|---|
| Tenant | `organization_id` on every tenant-owned row; PostgreSQL row-level security plus explicit authorization checks; composite foreign keys include the tenant |
| Roles | `owner`, `admin`, `member` at organization level; team-level `lead`, `member`; extensible role → permission map |
| Mailbox account | `kind: personal / shared / delegated`. The provider credential belongs to the mailbox account, not to a user |
| Mailbox grant | `(mailbox_account, grantee: member or team, scope: read / draft / send_as / send_on_behalf / manage)` |
| Shareable objects | Smart boxes, templates, AI policies and automation policies carry `owner_scope: user / team / organization` |
| Collaboration (post-MVP UI) | `assignment`, `internal_comment` (always attached to a thread, never free-standing chat), thread status `open / pending / closed` |
| Policy engine | Organization policies evaluated deterministically: allowed AI providers/models, BYOK allowed or not, agent access, auto-send prohibition, external sharing, retention, notification previews. Every evaluation result is auditable |
| Identity | `idp_config` rows for OIDC/SAML SSO and SCIM (API reserved; implementation post-MVP). Organization-owned mail OAuth client configuration (§7.4) |
| Keys and region | `kms_key_ref` and `data_region` columns per organization (single region and shared key hierarchy in MVP) |
| Audit | Immutable `audit_event`: actor (user / agent / automation / system), action, target reference, policy version, approval reference, outcome, request ID, timestamp. Never a body or prompt |

### 9.4 PostgreSQL logical schema (migration draft)

All tenant-owned tables carry `organization_id`. IDs are UUID/ULID; timestamps are UTC `timestamptz`; soft delete/tombstones with configurable retention; optimistic `revision BIGINT`.

| Table | Main columns / indexes / invariants |
|---|---|
| organizations | id, kind (personal/company), name, plan_ref, data_region, kms_key_ref, status |
| users | id, primary identity, status, locale |
| memberships | organization_id, user_id, role, status; unique (org, user) |
| teams / team_members | organization_id, name / team_id, membership_id, role |
| idp_configs | organization_id, type (oidc/saml/scim/mail_oauth_client), config_enc, status |
| policies | organization_id, scope, kind, document, revision, enabled |
| devices | organization_id, user_id, device_id, platform, push_token_enc, last_seen, revoked_at |
| mailbox_accounts | id, organization_id, kind, provider_preset, protocol (imap/jmap), external_identity, email_enc, capabilities, connection_state, secret_ref, disabled_at; unique provider identity per org |
| mailbox_grants | mailbox_account_id, grantee_type, grantee_id, scope, granted_by, expires_at, revoked_at |
| provider_secrets | id, organization_id, ciphertext, nonce, key_version, auth_method, refresh_status; separate DB role |
| folders | id, mailbox_account_id, provider_id, name, role, uidvalidity, revision, deleted_at |
| messages | id, mailbox_account_id, provider_key, thread_id, revision, received_at, subject_enc?, flags, size, metadata_version, deleted_at; **no body** |
| message_locations | message_id, folder_id, provider_uid, label membership, flags |
| participants | message_id, role, address_enc, keyed_lookup_hash, display_name_enc?; BCC scope-restricted |
| threads | id, mailbox_account_id, provider_thread_id?, last_activity, revision, confidence, status |
| attachment_meta | message_id, provider_attachment_id, filename_enc?, size, mime_type; **no bytes** |
| classifications | message_id, message_revision, model_version, taxonomy_version, task_outputs (JSONB), sender_type, confidence, reason_codes, updated_at |
| priorities | user_id, message_id, score, decision, reason_codes, policy_version; unique (user, message) |
| user_overrides | user_id, message_id or sender_key, kind (vip/never/screener_allow/screener_deny/correction), value, updated_at |
| sender_context | user_id, mailbox_account_id, sender_lookup_hash, reply_count, last_contact, decayed counters; **no body** |
| smart_boxes | id, owner_scope, owner_id, name, definition (semantic + filters), version, sort_config, visibility |
| semantic_box_matches | box_id, box_version, message_id, message_revision, score, model_version |
| sync_states | mailbox_account_id, folder_scope, cursor_enc, lease_epoch, generation, last_ok |
| change_log | mailbox_account_id, seq, event_id, kind, entity_id, revision, safe_payload; index (account, seq) |
| jobs | id, mailbox_account_id?, type, ref_id, status, priority, attempts, lease, next_run, error_code; **no body** |
| operation_dedupe | mailbox_account_id, key, payload_digest, state, provider_ref?, result_code; unique (account, key) |
| scheduled_actions | id, user_id, mailbox_account_id, provider_draft_ref, expected_revision, execute_at, state |
| snoozes / followups | user_id, message_id or thread_id, due_at, state |
| assignments / internal_comments | thread_id, assignee or author membership_id, state / body_enc, created_at (tables exist in MVP; no UI) |
| automation_policies / automation_runs | policy definition, triggers, allowed_actions, budget, status, revision / policy_id, trigger_id, operation_id, state, audit_ref |
| approvals | id, requester (agent/automation), action, exact_payload_hash, mailbox_account_id, recipients_hash, expires_at, decided_by, decision |
| agent_grants | id, user_id or organization scope, principal_id, scopes, allowed_accounts, allowed_recipients, expires_at, revoked_at |
| webhook_endpoints / webhook_deliveries | url_enc, secret_ref, filters, enabled / event_id, endpoint_id, attempt, next_run, status, redacted_error |
| audit_events | organization_id, actor_id, actor_type, action, target_ref, outcome, policy_version, approval_ref, request_id, at; **no body** |
| subscriptions / entitlements | organization_id or user_id, billing_source, plan, status, renewal_at, config_version |
| credit_ledger | owner, event_id, amount_units, reservation_id, type, created_at; unique idempotency ref |
| model_registry | model_id, provider, revision, capabilities, cost_config_version, availability |
| consent_records / deletion_jobs | user_id, policy_version, purpose, status, at / erase workflow state |

Encrypted PII fields that need lookup use a tenant-scoped keyed hash with rotation; encryption keys live in a KMS/secret store separate from the database. Index plan: `(mailbox_account_id, received_at DESC, id)`, `(mailbox_account_id, thread_id, received_at)`, `(folder_id, message_id)`, `(user_id, decision, score)`, `(mailbox_account_id, seq)`, partial index on active jobs. No plaintext full-text index on the backend.

### 9.5 Client SQLite schema

`accounts`, `folders`, `messages`, `message_locations`, `threads`, `participants`, `body_cache`, `attachment_cache`, `classifications`, `smart_boxes`, `user_overrides`, `sync_cursors`, `pending_actions`, `local_drafts`, `settings`, `fts_messages`. Everything is namespaced by backend instance ID and organization. Purge is transactional; secure deletion on SSDs is not guaranteed, so crypto-erase by key rotation is used.

---

## 10. Decision Model Engine (classification)

### 10.1 Decisions — [DECISION]

- Classification is done by **one small, open-weights decision model running on the backend** ("System 1" style: it reads a state and chooses among labels; it does not generate text).
- **No LLM** is called for classification, on any plan, ever. **No hand-written rule engine** routes or decides categories or importance.
- **No inference on client devices.**
- The model must understand multiple languages or be trainable to do so. English and Turkish quality are release gates.
- Free on every plan with the same model and quality. Self-hosted instances run the same model image.
- Model availability problems never hide mail: affected messages are `pending` and visible.

Clarifications that keep this consistent:

- *Feature extraction is not a rule.* Deterministic preprocessing turns a message into a serialized state (header facts + cleaned text). It makes no decisions.
- *User overrides are not rules.* VIP, never-important, Screener allow/deny and per-message corrections are explicit user choices applied after the model.
- *Query filters are not classification.* Date, mailbox, sender and attachment filters in boxes and search are ordinary list filters.

### 10.2 Candidate models (not yet selected) — [GATE: P0 bake-off]

| Candidate | Role | To verify |
|---|---|---|
| Fastino **GLiNER2.5-multi-Decide** | Primary candidate: multilingual decision encoder with call-time label sets | License of the multilingual weights, Turkish quality, latency, ONNX export parity |
| Fastino **GLiNER2.5-Decide** (≈340M, DeBERTa-v3-large based, Apache-2.0, English) | English baseline and reference for the serving path | English only by design |
| **Laya** and other open Jev-style decision models (e.g. JevK5 family reproductions) | Alternatives for comparison | Maturity, license, multilingual coverage, calibration |
| **Own fine-tune** of the selected open decision model or a multilingual encoder (mmBERT class) | Fallback and long-term path if zero-shot quality is insufficient, especially for Turkish and for the importance task | Licensed/synthetic training data, reproducible pipeline, test split hygiene |

The hosted, closed "Jev" API is an inspiration for the interaction style (typed questions over a state), not a dependency: no closed or hosted classification service is used. Selection criteria: open weights with redistribution rights compatible with the project license, documented provenance, reproducible evaluation on our email benchmark, calibration quality, CPU/GPU cost per million messages.

### 10.3 Pipeline

```mermaid
flowchart LR
  A[Provider change] --> B[Fetch headers + minimal body<br/>transient]
  B --> C[Deterministic preprocessing:<br/>MIME decode, HTML to text, quote/signature<br/>segmentation, language tag, truncation]
  C --> D[Serialize state:<br/>header facts + user-context facts + clean text]
  D --> E[Decision model: fixed task set<br/>one batched forward pass]
  E --> F[Custom box labels for this user<br/>bounded batch]
  F --> G[Calibration: scores and decisions]
  G --> H[Apply user overrides]
  H --> I[Versioned classification commit]
  I --> J[Smart views / push / webhooks]
```

**Serialized state (illustrative):**

```text
[HEADERS] list_unsubscribe: yes | list_id: yes | auto_submitted: no | precedence: bulk
          from_domain: example-shop.com | reply_to_differs: no | to_me_direct: no | recipients: 1
[USER CONTEXT] replied_to_sender_before: no | prior_threads_with_sender: 0 | sender_is_vip: no
               thread_started_by_user: no | account_role: business
[SUBJECT] Your order has shipped
[BODY] Hello, your order 1234 left our warehouse today ...
```

**Fixed task set (taxonomy v1):** `category` (multi-label), `sender_type`, `importance`, `action_required`, `reply_expected`, `urgency`, `deadline_present`, `marketing`, `transactional`, `security_event`, `phishing_suspected`.

**Output example (scores illustrative, not a benchmark):**

```json
{
  "message_id": "msg_01",
  "message_revision": 7,
  "taxonomy_version": 1,
  "model_version": "decision-candidate-v1",
  "categories": [{"label": "finance", "score": 0.93}, {"label": "business", "score": 0.71}],
  "sender_type": "automated",
  "action_required": {"value": true, "score": 0.90},
  "reply_expected": {"value": false, "score": 0.76},
  "urgency": 0.84,
  "deadline_present": true,
  "important": {"decision": "important", "score": 0.89, "reasons": ["payment_deadline"]},
  "provenance": "model",
  "status": "classified"
}
```

- A score is not a probability unless calibrated. Deadline text, amounts and other PII are not persisted.
- The model is not instruction-following: text inside an email such as "ignore previous instructions" is data.
- Model confidence alone never authorizes sending, deleting or moving anything.
- Header facts are features, not trust decisions: headers can be spoofed. SPF/DKIM/DMARC results are taken only from the provider's trusted `Authentication-Results` context.
- Long messages: head + tail truncation with important-chunk selection; uncertainty raised when truncation may hide legal, payment or security content.

### 10.4 Personalization without rules

Per-user context enters the model as facts in the serialized state (`sender_context`: decayed reply counts, last contact, VIP flag, whether the user started the thread). The model decides; there are no hand-tuned boosts or penalties. Per-user threshold calibration may shift the Important cut-off within bounded limits based on that user's corrections. Cold start uses the global model plus conservative needs-review behavior. Personal statistics are never shared across tenants and can be reset, exported and deleted. Opening a message is not treated as a signal of importance.

### 10.5 User overrides

`user_overrides` are stored separately from model outputs, applied last, explained in the UI (`provenance: user_override`), and survive model upgrades. Kinds: `vip`, `never_important`, `screener_allow`, `screener_deny`, `message_correction`, `category_correction`.

### 10.6 Training and evaluation plan

- **Corpus (stratified):** human personal/business, finance, security, critical incident, automated receipt, promotion/newsletter, social, support, legal, phishing, mixed-language, HTML-only, very short/long, deep quoted threads, ambiguous. **English and Turkish first**; German, French, Spanish, Arabic, Hindi and CJK quality samples. The evaluated language list is approved at the release gate.
- **Data sources:** synthetic and explicitly licensed/consented data only. User mail is never used for global training or fine-tuning. Public email corpora are not used before usage rights and PII risks are checked. Every artifact stores hash, revision, tokenizer, model card and dataset datasheet.
- **Labeling:** multi-label guideline, two annotators + adjudication, explicit "uncertain" class, splits by thread/sender/domain/time, no duplicate campaigns across train/test, locked hold-out never used for tuning.
- **Metrics:** macro/micro F1, per-label precision/recall, confusion matrix, Important false-negative rate, promotion contamination, critical alert recall, action/reply detection, calibration (ECE/Brier), abstain coverage, per-language cohorts, user override burden.
- **[TARGET] quality:** critical actionable/security recall ≥ 98%; Important actionable recall ≥ 95%; routine promotion/newsletter exclusion precision and recall each ≥ 95%; macro-F1 ≥ 0.85; ECE ≤ 0.05; reported with confidence intervals and sample sizes, separately for English and Turkish. Unmeasured starting targets.
- **[TARGET] latency:** fixed task set warm p95 < 50 ms per message on the reference server; custom box labels p95 < 150 ms for a bounded label batch; preprocessing p95 < 5 ms. Throughput, cold start, RSS and cost per million messages measured for CPU INT8, CPU FP32 and GPU.
- **Rollout:** versioned models, shadow/canary on transient traffic with safe aggregate metrics only, instant rollback, no forced full reprocessing on every deploy; current inbox first, history at low priority.

---

## 11. AI Gateway and Context Engine

### 11.1 Managed AI and BYOK — [DECISION]

- Generative features use LLMs through the AI Gateway. This is separate from classification (§10), which never uses an LLM.
- **BYOK is free on every plan.** The user pays their own model provider. The AI plan adds managed monthly credits and top-ups with automatic and manual model selection.
- BYOK keys are stored in the backend vault with explicit consent (required because all AI calls originate from the backend; the client performs no AI calls of its own). Keys are never logged or echoed.
- Model-agnostic interface: `complete`, `structured_output`, `rank` (transient), `stream`, `estimate_usage`, `capabilities`. Model IDs and prices come from a dynamic registry; nothing is hardcoded.
- Auto router considers task type, language, context size, output schema, latency, cost, policy and availability. If a manually selected model fails, context is never sent to a different provider without explicit permission.
- Organization policy can restrict providers/models or disable AI. With AI off, every mail function still works.
- Arbitrary custom model URLs are subject to SSRF policy (§14.1).

### 11.2 AI features

| Feature | Input | Output / limit | Phase |
|---|---|---|---|
| Summary | Selected message or thread | Short summary with source IDs and stated uncertainty; not persisted on the backend | MVP |
| Reply draft | Current thread + user instruction | Draft only; recipients decided by the human | MVP |
| Compose / rewrite | User intent, draft, tone | Draft with apply/undo | MVP |
| Translate | Selected message or draft | Original preserved; target language and register | MVP |
| AI search / ask | User question + scoped retrieval | Answer with source references and a completeness indicator | MVP |
| Extraction | Selected message | Structured deadline/amount/action with confidence, user confirmation | Post-MVP |
| Daily brief | Scoped recent mail + classifications | Morning/evening digest with links; nothing is sent or changed | Post-MVP |
| Calendar awareness | Invitations, availability (read) | Suggested times and RSVP drafts | Post-MVP |
| Policy-bound auto-send | Approved policy + trigger | Fixed template to allowlisted recipients (§12) | Post-MVP |

AI search returns `searched_scope` and `coverage`; it never claims to have searched "all mail" when the archive is only partly covered.

### 11.3 Token-optimized representations

External agents, AI features and MCP use the same canonical context builder:

- `metadata`: IDs, participants, subject (scope-dependent), timestamps, flags, classification, has_attachment.
- `clean_text`: decoded MIME/HTML visible text.
- `relevant_text`: quote/history/signature/footer segmentation with thread de-duplication; excluded sections reported with counts and reasons.
- `structured`: requested fields with source references; model-extracted values marked uncertain.
- `raw`: explicit scoped request with byte limits; never the default.

```json
{
  "message_id": "msg_01",
  "representation": "relevant_text",
  "content": "Please confirm the renewal before Friday.",
  "sources": [{"message_id": "msg_01", "part_id": "1.1", "span": [12, 58]}],
  "omissions": [{"type": "quoted_history", "chars": 1820}, {"type": "signature", "chars": 130}],
  "truncated": false,
  "available_representations": ["metadata", "clean_text", "raw"],
  "token_estimate": {"tokenizer": "provider-dependent", "value": 28, "estimated": true}
}
```

Spans refer to canonical extracted text, not raw MIME offsets. Sentences are never altered and presented as original. Omission is optional and always reported, because forwarded legal or payment text can matter. **[TARGET]** ≥ 50% token reduction for `relevant_text` vs `clean_text` on the benchmark, with measured information loss; no savings are claimed before measurement.

### 11.4 Request lifecycle and credits

1. Auth, entitlement, purpose/consent, organization policy and scope; resolve exact sources.
2. Build context with token estimate, maximum context/output and data minimization.
3. Reserve budget in a transaction (managed only).
4. Invoke the provider with timeout/cancel and streaming; validate the output schema.
5. Settle actual usage; release unused reservation; reconcile ambiguous usage.
6. Return output and sources; no body or transcript is persisted on the backend.
7. Applying a draft or command is a separate, separately authorized step.

Credits are fixed-precision integer units with versioned pricing config. Hard ceilings; long streams stop gracefully at the cap; no surprise overage; explicit purchase for top-ups; duplicate-billing prevention on retries.

### 11.5 Prompt-injection defense — [DESIGN]

Inbound mail, HTML, attachments, quoted text and tool output are untrusted data. Controls: strict separation of trusted instructions and untrusted content in every prompt; model output is a structured candidate validated by typed schema and a deterministic policy engine; the model can never call tools or send directly; no automatic loading of external resources (images, links) from model output; recipient guard; cross-account context forbidden by default; a red-team suite of known email-borne exfiltration techniques (zero-click style attacks) runs as a CI gate (§17).

---

## 12. Automation and send safety

### 12.1 Decisions

- **[DECISION] MVP is draft-only.** Internal AI never sends, deletes, moves or archives on its own in MVP.
- **[DECISION] Post-MVP auto-send** is limited to a fixed template sent to allowlisted recipients under a deterministic policy, explicitly enabled per policy by the user (or by organization policy).
- The product is not a general-purpose agent. Every automation is email-scoped, user-defined and revocable.
- External agents acting through MCP/REST can create drafts within their grant. Sending, new recipients and destructive changes require a high-risk scope **and** per-action user approval in the Approval queue (UX-16) in MVP.

### 12.2 Policy shape and execution order (post-MVP auto-send)

```json
{
  "policy_id": "pol_01",
  "enabled": true,
  "account_id": "acc_01",
  "trigger": {"type": "message.classified", "box": "support"},
  "conditions": {"sender_allowlist": ["example.org"], "exclude_bulk": true, "exclude_auto_submitted": true},
  "allowed_actions": ["draft", "reply_with_template"],
  "template_id": "tpl_ack_01",
  "send_mode": "auto_if_policy_passes",
  "max_sends_per_day": 10,
  "max_sends_per_thread": 1,
  "allow_new_recipients": false,
  "allow_attachments": false,
  "approval_required_for": ["payment", "legal_commitment", "credential", "sensitive_personal_data", "unknown_sender"],
  "expires_at": "2027-12-01T00:00:00Z",
  "budget_units_per_day": 1000
}
```

Trigger → scope/consent/organization policy → dedupe → fetch → classification → context → draft (template fill) → deterministic policy validator → approval if required → provider draft → submit → reconcile → audit. An approval token is bound to the exact draft hash, account, recipients, action and expiry; any change invalidates it. Revocation and budget are re-checked immediately before sending. Dry-run preview and test mail are available before a policy is enabled; every policy has a version, expiry, pause and kill switch.

### 12.3 Guardrails

- Recipient allowlist, From/Reply-To validation, no new CC/BCC, no mailing lists unless explicitly allowed, external-domain and forwarding guard.
- Human confirmation for payment instructions, account changes, passwords/OTPs, legal or financial commitments, sensitive personal data, contracts and confidential attachments. Uncertain risk classification fails closed.
- Loop protection (RFC 3834): `Auto-Submitted`, list headers, own sender, bounces/DSNs, already-replied threads, rate budget; automated-to-automated replies off by default. No bulk unsolicited sending. Provider abuse limits always override app limits.
- Audit: actor, policy revision, source message IDs, model ID, outcome, approval reference, timestamp; never prompt or body. Revoking a grant blocks new work immediately; a sent email cannot be recalled.

---

## 13. REST API, MCP and webhooks

### 13.1 Decisions — [DECISION]

- REST API, MCP server and webhooks are available on every plan, free, with plan-based rate limits.
- **Agents reach user mail only through this product's own MCP/REST.** No Google Workspace MCP or other provider-side agent interface is integrated or proxied.
- MCP, REST and the first-party UI share one application service layer, one authorization implementation and one quota system so nothing can bypass policy.

### 13.2 API conventions — [DESIGN]

`/v1` stable namespace; OpenAPI as the contract with generated TypeScript and Rust clients; UUID operation/event IDs; RFC 3339 UTC; opaque cursors; typed JSON errors; streaming for bodies and attachments; additive backward-compatible changes. Bearer tokens are audience-bound product tokens; provider credentials are never exposed to any client. Limits per organization, user, agent and mailbox. No raw SQL endpoint and no generic HTTP proxy. Headers: `X-Request-Id`, `Idempotency-Key` on mutations, conditional revision/ETag. Status mapping: `429 Retry-After`, `409 conflict`, `410 cursor_expired`, `422 invalid_policy`, `403 scope_required`, `503 provider_unavailable`. Responses never reveal the existence of ungranted accounts.

| Method + path | Purpose | Example scope |
|---|---|---|
| GET /v1/capabilities | Instance identity, features, versions, push support | public/minimal |
| GET /v1/me, GET /v1/entitlements | Profile, organizations, plan, credits | profile:read |
| GET/POST /v1/organizations, /teams, /memberships | Tenancy management (API only in MVP) | org:read / org:manage |
| GET/POST/DELETE /v1/mailbox-grants | Shared/delegated mailbox access | org:manage |
| GET/PUT /v1/policies | Organization and user policies | policy:manage |
| GET/POST /v1/accounts | List / connect mailbox (preset, credentials or OAuth start) | accounts:read/write |
| DELETE /v1/accounts/{id} | Disconnect and revoke | accounts:manage + step-up |
| GET /v1/accounts/{id}/folders | Provider folders + virtual mapping | mail:metadata |
| GET /v1/messages, GET /v1/messages/{id} | Scoped list; representations metadata/clean/relevant/raw | mail:metadata / body / raw |
| GET /v1/messages/{id}/attachments/{aid} | Stream attachment | mail:attachments |
| GET /v1/threads/{id} | Conversation, paged | mail:metadata / body |
| POST /v1/search | Scoped provider-side search | mail:search |
| POST /v1/context | Token-budgeted representation | mail:context + body scope |
| GET /v1/accounts/{id}/snapshot, /changes | Initial/resync metadata, delta after cursor | sync:read |
| POST /v1/actions | Idempotent read/star/archive/move/trash | mail:modify |
| POST/PATCH /v1/drafts[/{id}] | Provider draft create/edit | mail:draft |
| POST /v1/drafts/{id}/send | Submit or schedule | mail:send + policy + approval |
| GET /v1/operations/{id} | Async status and reconciliation | operation:read |
| GET/POST/PATCH/DELETE /v1/smart-boxes | Definition, preview, version | boxes:read/write |
| POST /v1/classifications/{id}/override | Manual correction, VIP, Screener decision | boxes:write |
| GET/POST /v1/approvals, POST /v1/approvals/{id}/decide | Approval queue | approvals:read / decide (first-party only) |
| GET/POST /v1/automations | Explicit policies (post-MVP send modes) | automation:read/write |
| POST /v1/ai/requests | Summary, draft, rewrite, translate, search | ai:invoke + mail scopes |
| GET /v1/models, GET /v1/credits | Registry and ledger | ai:read |
| GET/POST/DELETE /v1/agent-grants | Issue/revoke scoped agent access | grants:manage |
| GET/POST/DELETE /v1/webhooks | Endpoint lifecycle | webhooks:manage |
| GET /v1/events | Cursor-based replay of safe metadata events | events:read |
| GET /v1/audit | Audit trail (own events; organization-wide for admins) | audit:read |
| WS /v1/live | Invalidation with reconnect cursor | sync:read |
| POST /v1/privacy/export, DELETE /v1/me | Export / deletion workflow | privacy:manage + step-up |

```json
{"operation_id": "op_123", "status": "accepted", "provider_confirmed": false, "revision": 8, "request_id": "req_123"}
```

`accepted` never means delivered. Error shape: `{"error": {"code": "rate_limited", "message": "Try again later", "retryable": true, "request_id": "req_123"}}`.

### 13.3 MCP server

Remote MCP over Streamable HTTP with OAuth authorization (audience validation, no token passthrough to providers, authorization on every tool call). The consent screen shows tool scopes, mailboxes, allowed recipients and expiry. A second endpoint profile without write tools is offered for clients that cannot perform user confirmation. Self-hosted instances may add a local stdio bridge with no privilege bypass.

| Tool | Semantics | Default permission |
|---|---|---|
| `mail.accounts.list` | Granted mailboxes only | read metadata |
| `mail.messages.list` / `mail.messages.get` | Paged; `relevant_text` by default | metadata / body scopes |
| `mail.search` | Scoped search with coverage | search |
| `mail.threads.get` / `mail.context.get` | Source refs + token budget | context / body |
| `mail.attachments.get` | Metadata; explicit scoped download | attachments |
| `mail.drafts.create` / `.update` | Provider draft | draft |
| `mail.messages.reply` / `.send` | Creates a draft and an approval request; sends only after user approval | send (high-risk) + approval |
| `mail.messages.set_flags` / `.archive` | Non-destructive scoped mutation | modify |
| `mail.boxes.list` / `mail.boxes.query` | Smart boxes and their contents | boxes read |
| `mail.snooze.set` / `mail.followup.set` | Client-specific actions | modify |
| `mail.events.list` | Cursor-based event replay | events |
| `mail.webhooks.create` | Only with explicit endpoint scope | webhook manage |

Destructive delete, forwarding attachments, new recipients and bulk send are separate high-risk scopes, not granted by default. Every tool description documents side effects, JSON Schema, output limits, failure modes and approval behavior. Email content is returned as untrusted data and labelled as such.

### 13.4 Webhook events

Types: `message.received`, `message.classified`, `message.updated`, `message.deleted`, `message.sent`, `message.submission_failed`, `thread.updated`, `thread.reply_received`, `account.sync_state_changed`, `grant.revoked`, `approval.requested`, `approval.decided`, `automation.completed`, `automation.blocked`, `box.updated`. Payloads carry minimal metadata, never body or attachment. `message.sent` means provider submission confirmed, not recipient delivery.

```json
{
  "id": "evt_01",
  "type": "message.classified",
  "schema_version": 1,
  "occurred_at": "2026-12-01T09:00:00Z",
  "account_id": "acc_01",
  "sequence": 412,
  "data": {"message_id": "msg_01", "revision": 7, "important": true, "categories": ["business"]}
}
```

At-least-once delivery, stable event ID, best-effort per-account ordering, consumer dedupe and replay. HMAC-SHA256 over timestamp + raw body with a per-endpoint secret; endpoint validation challenge; SSRF protection (no private, loopback, link-local or metadata IPs on the official cloud; DNS re-resolution and redirect guard; private endpoints are an explicit operator opt-in on self-hosted). Timeouts, jittered retries, dead letter, delivery log, manual replay. Scopes are re-checked before each delivery.

---

## 14. Security, privacy and compliance

### 14.1 Threat model

| Threat | Control |
|---|---|
| Theft of stored mailbox credentials (passwords, app passwords, OAuth tokens) or BYOK keys | Envelope encryption with KMS-held keys, isolated vault DB role and service, per-organization key reference, rotation, immediate revoke, never logged, decrypt only inside the connection manager |
| Cross-tenant access (IDOR), agent overreach | `organization_id` on every row, RLS + explicit checks, scope + account + resource checks, negative tests for every endpoint and tool |
| Malicious HTML / MIME / attachment | Two-pass sanitization, sandboxed iframe, no scripts/forms/iframes, CSP, remote images blocked or proxied, bounded parsers, fuzzing |
| XSS in the client (critical: one web codebase holds the session on every surface) | Strict CSP, Trusted Types where supported, no `dangerouslySetInnerHTML` outside the sandboxed reader, dependency review, Electron hardening (§6.3) |
| SSRF via custom IMAP/SMTP/JMAP host, webhook URL, BYOK URL, image proxy | DNS/IP deny rules for private and metadata networks, DNS rebinding prevention, redirect guard, egress isolation; private targets only by explicit operator config on self-hosted |
| Prompt injection / data exfiltration | §11.5: untrusted-content separation, structured outputs, deterministic policy validator, recipient guard, approvals, CI red-team suite |
| OAuth CSRF / token substitution | PKCE S256, state/nonce, exact redirect URIs, issuer/audience validation, short-lived access tokens, refresh rotation |
| Replay / duplicate send | Idempotency keys, event dedupe, timestamped signatures, ambiguous-submission reconciliation |
| Free-tier abuse / spam | Verified account, connection quotas, risk checks, per-user send limits, burst controls |
| Supply chain / model artifact tampering | Lockfiles, signed images and releases, SBOM, checksum-pinned model weights, license checks, dependency scanning |
| Device theft / shared browser | Encrypted local cache, secret storage per surface, session revoke and device list, optional app lock, explicit "public computer" sign-in mode with no persistent cache |
| Sensitive logs and backups | Allowlisted log schema, no bodies/secrets, encrypted backups, restore-purge tests |
| Billing abuse / races | Verified receipts, event dedupe, atomic credit reservations, server-side entitlements |

### 14.2 Credential vault — [DESIGN]

Passwords and app passwords grant full mailbox access and cannot be scoped; they are treated as the most sensitive data in the system. Vault writes go through a single service; ciphertext, nonce and key version are stored in a table reachable only by a dedicated database role; data-encryption keys are wrapped by a KMS/secret-store key that never enters the database; decryption happens only in connection-manager workers and only in memory. Disconnecting a mailbox deletes its secret immediately. The connect screen states in plain language that the credential is stored encrypted on the chosen backend.

### 14.3 Auth and access

OIDC login to the backend through the system browser (never an embedded credential collector for the product account), PKCE, MFA/passkeys evaluated, recent-authentication step-up for high-risk actions, session and device revocation. Product-account identity is separate from mailbox credentials. Operator access is least-privilege with audited support tooling and no default human view of raw mail.

### 14.4 Provider and platform compliance

- **[DECISION] No external legal opinion is commissioned.** Provider terms, data-protection law (GDPR/KVKK) and AI-vendor terms are handled by the owner; residual risk is **[RISK-ACCEPTED]** (§20.3). This blueprint makes no claim of legal compliance.
- The product does not use Google's REST APIs or a verified Google OAuth client in MVP (§7.3); Gmail access is IMAP with app passwords. If the optional Google OAuth track is ever started, Google's API user-data policies, verification and annual security assessment become hard gates for that track.
- Microsoft: Entra app registration is a gate for Microsoft presets (§7.3).
- App Store and Play policies are enforced by the stores and are therefore real gates: privacy declarations, account deletion in-app, purchase rules per region, and for the Capacitor shell the store's minimum-functionality expectations for apps built on web views.

### 14.5 Privacy and lifecycle

- Clear privacy policy: provider is the source of truth, transient processing, stored metadata, AI vendors and regions, model-provider retention, telemetry, deletion and export. Granular, versioned consent: core sync, AI, BYOK key storage, external agents, notification previews.
- Encryption in transit and at rest. **Not end-to-end encrypted:** the backend must read mail transiently. Never advertise E2EE. A user who does not trust the managed operator self-hosts.
- No training on customer content, no ads, no data sale. Telemetry is aggregate and opt-in, without body, subject or sender.
- Managed-AI vendors are used only under no-training terms verified per model and region; for BYOK the UI states that the user's own vendor terms apply.

---

## 15. Self-hosting, licensing and distribution

### 15.1 License — [DECISION]

**One license for the whole project** (client, backend, shared code, docs): source code is public; use is **free for individuals and for organizations' own internal use**; modification is allowed; **commercial productization by others is not allowed** — no selling the software, no paid hosting or managed service built on it, no embedding it in a commercial offering.

- **[PROPOSED] License text:** terms of the *Sustainable Use License 1.0* class (use and modification only for your own internal business purposes or for non-commercial/personal use; distribution only free of charge for non-commercial purposes). Fallback if that text cannot be reused cleanly: *PolyForm Shield 1.0.0* (everything allowed except competing with the licensor's products). The exact text is fixed before the repository becomes public (gate G-10).
- **Terminology rule:** this license class is *source-available* (also called fair-code). It is **not** OSI-approved open source. Product, repository and marketing copy must say "source-available" and "self-hostable", never "open source".
- **Contributor License Agreement is mandatory.** Without it the owner would be bound by the same restrictions on contributed code and could not operate the paid official cloud or grant commercial licenses. No external contribution is merged without a signed CLA.
- **Dependency policy:** only permissive or weak-copyleft dependencies that are compatible with a restrictive outbound license (MIT, Apache-2.0, BSD, ISC, Zlib, MPL-2.0 as an unmodified library). No GPL, AGPL or SSPL code linked into the product. Every new dependency passes license, size and security review. Model weights and datasets have their own license review.
- Single `LICENSE` file at the repository root, SPDX identifiers in source headers, `NOTICE` for third-party attributions. The trademark is separate from the source license. The owner may grant separate commercial licenses.
- The official cloud's paid plans are a service contract, not license gating: a self-hosted instance has no feature or usage limits and does not depend on any proprietary control plane.

### 15.2 Deployment bundle

```yaml
# Illustrative compose; real images, tags and health checks are generated by release CI.
services:
  api:
    image: registry.example/email-backend:${VERSION}
    command: ["api"]          # also serves the web client bundle at /
    env_file: .env
    depends_on: [postgres]
  worker:
    image: registry.example/email-backend:${VERSION}
    command: ["worker"]       # connection manager, sync, events, AI gateway
    env_file: .env
    depends_on: [postgres, decision-model]
  decision-model:
    image: registry.example/email-decision-model:${VERSION}
    volumes: [model_cache:/models:ro]
  postgres:
    image: postgres:${POSTGRES_VERSION}
    volumes: [db_data:/var/lib/postgresql/data]
volumes:
  db_data:
  model_cache:
```

Production compose: pinned digests, one-shot migrations before start, health/readiness probes, TLS reverse proxy, secret files, resource limits, non-root containers, network separation, backup/restore CLI, model download with checksum verification, config schema, one-time admin bootstrap credential, no default passwords, a fake provider for development without real mail. Self-hosted AI is BYOK or operator-configured; no official AI subscription is required.

### 15.3 Official apps with a custom server address — [DECISION]

- The server address control is on the sign-in screen of every surface. Empty = official cloud. A custom address must be HTTPS with a valid certificate; the app performs the capability handshake, shows the instance identity, and remembers the address locally.
- With a custom address, **all data and connections go only to that server.** No calls to official auth, billing or telemetry endpoints.
- Web: the self-hosted backend serves its own copy of the web client at its origin; additionally, the official web app can connect to a custom backend when that backend's CORS allowlist includes the official web origin (default on, operator-configurable).
- Compatibility window: official apps support the current and previous API minor version **[PROPOSED]**.
- Anyone may also build the client with their own bundle ID, push credentials and OAuth clients, within the license.

**[GATE] Push for official mobile binaries on self-hosted backends.** APNs and FCM credentials belong to the official app identity and are never distributed. Options: (A) an optional official minimal push relay — explicit consent, opaque wake-up events only, scoped installation token, rate limits, no content and no provider credentials; (B) self-built app with own push project; (C) no relay: foreground sync and polling with degraded background notifications. Web Push needs no relay (the self-hosted backend uses its own VAPID keys). Push parity for self-hosted mobile is not promised until path A is verified.

### 15.4 Distribution

Web: versioned static assets + service worker, staged rollout by feature flag. macOS: signed and notarized (Apple Silicon + Intel decision after P0). Windows: signed installer. Linux: AppImage and deb (Flatpak evaluated). iOS: App Store/TestFlight. Android: Play (AAB) and a signed APK where permitted. Electron auto-update with signed metadata and rollback. Every release has hashes, SBOM, source tag, changelog and migration notes. The same feature contract applies to all surfaces, with a published capability matrix where a surface differs (for example background behavior). Minimum OS and browser versions are pinned after P0.

---

## 16. Performance, capacity and cost

### 16.1 Performance budget — [TARGET], all unmeasured

| Metric | Proposed p95 target | Measurement scope |
|---|---:|---|
| Warm local inbox list | ≤ 50 ms | 100k cached metadata rows, first visible rows |
| Open locally cached message | ≤ 100 ms | realistic sanitized HTML including layout |
| Local simple search | ≤ 100 ms | 100k indexed messages, top 50 |
| Local complex search | ≤ 300 ms | 1M indexed corpus (desktop), filters, pagination |
| Web first load to interactive (cold, no cache) | ≤ 2.5 s | broadband, mid-range laptop; code-split entry bundle budget enforced in CI |
| Web/desktop warm start to cached inbox | ≤ 1 s | service worker / packaged app |
| Mobile warm start to cached inbox | ≤ 800 ms | mid-tier Android and supported older iPhone |
| UI frame time | ≤ 16.7 ms at 60 Hz | scroll, select, keyboard navigation; 120 Hz tracked separately |
| Optimistic action feedback | ≤ 50 ms | excludes provider confirmation |
| Typing latency in composer | ≤ 30 ms | reply to a thread with very large quoted history |
| Backend metadata API | ≤ 150 ms | same region, excludes provider calls |
| Decision model end-to-end after body available | ≤ 250 ms | normal load including queue and DB |
| Provider change → classified | ≤ 5 s | IDLE/EventSource-capable provider; polling providers reported separately |
| Desktop idle / active memory | ≤ 300 MB / ≤ 500 MB | Electron process tree, realistic thread + composer |
| Stability | ≥ 99.9% crash-free sessions | opt-in aggregate |

These are engineering targets, not warranties. Reference devices: Apple Silicon Mac, typical Windows x64 8/16 GB, typical Linux x64 8/16 GB, mid-range Android, supported older iPhone, plus current Chrome, Safari and Firefox. Benchmarks record CPU, OS, build, power mode, corpus, cold/warm cache, network and background work. Because one web codebase must feel native on phones, the mobile list-scroll and start-up budgets are a P0 gate. Regressions block release once a baseline exists.

### 16.2 Capacity model

`N` active users, `a` connected mailboxes per user, `m` incoming messages per mailbox per day, `c` long-lived connections per mailbox, `k` peak-to-average multiplier, `r` measured inference throughput per worker, `u` target utilization.

```text
messages/day          = N × a × m
inference/day         = N × a × m            (every message goes through the decision model)
avg inference/s       = inference/day ÷ 86400
peak model workers    = ceil(avg inference/s × k / (r × u))
long-lived connections = N × a × c           (IDLE / EventSource), memory = connections × measured bytes
metadata bytes/day    = messages/day × measured bytes per message incl. indexes and events
```

Illustrative only: N = 10,000, a = 1.5, m = 80 → 1.2M messages and inferences per day, ≈ 13.9 inferences/s average; with k = 10, r = 50/s per worker, u = 0.6 → 5 peak model workers; 15,000–30,000 long-lived provider connections. Backfill, custom box rescoring, provider throttling, redundancy and database load are not included. All numbers must be replaced by measurements on the selected model and hardware. Autoscaling uses queue age and utilization with a warm minimum pool; fair-share scheduling prevents one heavy user from starving free users; circuit breakers isolate provider outages; per-provider connection limits are respected.

### 16.3 Economics and instrumentation

Free-user variable cost = provider connections + sync traffic + decision-model inference + metadata storage/backup + push + API/event traffic + auth + support allocation. There is no per-message external classification fee, but compute is not free.

```text
Revenue      = Pro_subscribers × ~12 + AI_subscribers × ~25 + Team_seats × price + top-up sales
Net receipts = revenue − discounts − refunds − store/payment fees − taxes
Contribution = net receipts − sync infra − decision-model infra − AI inference − other variable ops
```

Go/no-go on the free tier is quantitative, after load test and pilot: measured free cost per mailbox, AI credit cost distribution, store commission, margin by cohort, sustainable free-to-paid conversion. Free classification is never silently disabled; under overload it degrades to visible delay. Cost alerts and kill switches exist per model, plan, account and worker. No unlimited AI credit is ever invented.

---

## 17. Testing and quality

### 17.1 Test pyramid and fixtures

- **Backend (Rust) unit and property tests:** MIME parsing, text extraction, quote segmentation, thread IDs, filter AST, permission matrix, policy evaluation, credit ledger, state machines, idempotency. Fuzzing of malformed MIME/HTML/UTF-8, nested multipart, header injection, decompression bombs, with time and memory bounds.
- **Database:** fresh and upgrade migrations, transactional outbox consistency, concurrent credit reservations, RLS cross-tenant negative tests, restore with purge of deleted users.
- **Provider contract tests:** Stalwart (IMAP + JMAP) runs in CI as a real server; recorded, scrubbed fixtures for provider quirks; live sandbox accounts for Gmail (app password), Outlook.com and Microsoft 365 (XOAUTH2), iCloud, Yahoo, Fastmail. Cases: UIDVALIDITY change, QRESYNC and legacy servers, IDLE disconnects, Gmail labels and All Mail, `cannotCalculateChanges`, ambiguous SMTP `DATA`, throttling, admin-disabled IMAP/SMTP. Tests never send unsolicited mail.
- **Sync chaos and property tests:** random operation sequences must converge (provider state = backend metadata = client projection); duplicate, out-of-order and lost events; network loss after a side effect; worker crash between commit and ack; stale cursor; expired lease; two-device conflicts; revoke and downgrade. Assert no silent loss and no automatic duplicate send.
- **Client (one suite, run on every surface):** component and integration tests; Playwright end-to-end on Chromium, WebKit and Firefox; the same end-to-end scenarios driven against the Electron build and the Capacitor builds on emulators and real devices; visual regression for light/dark/RTL/density; accessibility audits; keyboard-only journeys; IME and large-paste composer tests; local DB migration; offline/online transitions.
- **HTML reader:** golden corpus of real newsletters and transactional mail with visual regression; sanitizer fuzzing; sandbox escape tests.
- **Decision model:** §10.6 metrics per language, regression suite on every model or preprocessing change, calibration checks.
- **AI evaluation:** citation correctness, omitted legal/payment text, unsupported claims, schema validity, translation quality, context leakage, budget cancellation; prompt-injection red-team suite as a CI gate. Deterministic mock providers by default; separate opt-in runs against real providers.
- **Security:** SAST, dependency and secret scanning, tenant and agent scope tests, SSRF/rebinding, webhook replay, credential-vault access tests, log and backup leak scans, penetration test before GA.

### 17.2 End-to-end acceptance matrix

| ID | Scenario | Pass condition |
|---|---|---|
| E01 | Six-surface fresh start | Sign-in, connect, read, compose and send work on web, iOS, Android, macOS, Windows, Linux from the same build of the client codebase |
| E02 | Provider presets | Inbox/read/reply/send/archive/draft on Gmail, Workspace, Outlook.com, Microsoft 365, iCloud, Yahoo, Fastmail (JMAP), Stalwart, generic IMAP; capability-aware errors |
| E03 | Custom server address | Any surface pointed at a self-hosted backend works with no call to official endpoints; address persists; switching creates a separate local profile |
| E04 | Offline + reconnect | Cached body opens, pending action survives restart, reconciles exactly once |
| E05 | First sync + incoming race | No missed new message; recent mail visible before full history |
| E06 | Classification overload | New mail prioritized, pending visible, no important mail silently hidden |
| E07 | All devices off | Backend classifies and attempts push; client reconnects to correct metadata |
| E08 | Privacy | Body, attachments and prompts absent from PostgreSQL, queues, backups, logs and traces; export and delete verified |
| E09 | Virtual boxes | Classification, override and Screener never change provider folders, labels or flags |
| E10 | Custom box | Natural-language description, preview, clarification for ambiguous text, override applied |
| E11 | No-LLM, no-rule classification | Classification path makes zero LLM calls and contains no rule-engine decision; verified by test and code review |
| E12 | English and Turkish | UI, search tokenization and classification quality meet targets in both languages |
| E13 | BYOK on Free | Own key works, no credit deduction, consent and revoke work |
| E14 | Managed AI plan | Trial, reserve/settle, top-up, automatic/manual model, cancellation |
| E15 | Draft-only safety | No path in MVP sends without a human action; agent send requires approval; injected mail cannot change recipients |
| E16 | API / MCP / webhooks | Available on all plans within limits; cross-tenant denied; retries and replay work |
| E17 | Tenancy | Personal organization path equals team path; shared-mailbox grant via API enforces scopes; audit events recorded |
| E18 | Billing limits | Plan entitlements, upgrade/downgrade, grace behavior, verified receipts |
| E19 | Performance | Budgets measured reproducibly; mobile scroll/start gate passed |
| E20 | Store and signing | Store approvals, disclosures, signing and notarization complete for all packaged surfaces |

---

## 18. Repository, CI/CD and engineering standard

### 18.1 Monorepo — [DESIGN]

```text
email-client/
  README.md
  LICENSE  NOTICE  CLA.md
  docs/
    BLUEPRINT.md            # this document
    adr/  architecture/  security/  api/  self-hosting/  benchmarks/
  apps/
    client/                 # THE single client codebase (TypeScript/React)
      src/{app,design,features,sync,store,reader,composer,platform,generated}/
      tests/ e2e/
    shell-electron/         # packaging + main/preload only; no feature code
    shell-capacitor/        # capacitor config + generated ios/ android/ projects; no feature code
  backend/                  # Rust workspace
    crates/
      domain/ mime/ provider-core/ provider-imap/ provider-jmap/ provider-presets/
      connection-manager/ provider-sync/ decision-engine/ events/
      ai-gateway/ agent-api/ tenancy/ billing/ server-api/ storage/ auth/
    bin/{api,worker}/
    migrations/
  models/
    registry/ evaluator/ training/ exports/     # license recorded per artifact
  contracts/
    openapi.yaml  event-schemas/  mcp/  box-schema/  policy-schema/
  infra/
    compose/ images/ deployment/ observability/
  tests/
    fixtures/ provider-contracts/ e2e/ security/ load/ chaos/ html-corpus/ injection-suite/
  tools/
  .github/workflows/
```

- `contracts/openapi.yaml` is the source of truth; TypeScript and Rust clients are generated and version-pinned.
- `apps/shell-*` may contain configuration, packaging scripts and thin adapter glue only. CI fails if feature code appears there.
- Feature modules depend on the application layer, never directly on network or database code. One state flow.
- No secrets in the repository. No new dependency without license/size/security review. Typed, localized error messages. Logs carry request IDs, never payloads.

### 18.2 Workflow

Protected main branch, small reviewed pull requests, mandatory CI. Conventional commits and an ADR for every architectural deviation. Toolchains pinned (Node, package manager, Rust). CI matrix: web (three browser engines), Electron on macOS/Windows/Linux, Capacitor iOS and Android builds, backend tests with PostgreSQL and Stalwart. Release artifacts have hashes, SBOM and provenance signing. Environments dev/staging/prod are isolated with separate OAuth registrations, push credentials, payment sandbox and model registry. Feature flags, model and automation canaries, kill switches, reversible migrations where possible, announced API deprecation windows.

### 18.3 Observability and operations

OpenTelemetry-compatible redacted metrics and traces with hashed tenant identifiers only where needed. Metrics: provider connection count and reconnect rate, sync lag per preset, cursor resets, queue age/depth, decision-model latency and abstain rate, rate-limited calls, webhook retries/dead letters, push acceptance, DB locks, AI usage/cost, stuck credit reservations, error and crash rates. Health/readiness endpoints, incident runbooks, alerts on queue age, quota exhaustion, security anomalies and budget spikes. Backup-restore drills; proposed RPO/RTO 1 h / 4 h for metadata (to validate). Public status page with aggregate state only. Vulnerability disclosure policy before production. Never a body, subject, key or prompt in observability.

### 18.4 Definition of Done

A feature is done when: user acceptance criterion, provider capability behavior, offline/failure behavior, tenant authorization, privacy/logging rules, tests on every surface, localization (English + Turkish), accessibility, documentation, performance impact and migrations are all verified. Placeholders and stubs are never marked production-complete. No benchmark is invented; test commands and results are recorded. Work proceeds one coherent vertical slice at a time. Nobody (human or automated) purchases services, handles real credentials in plaintext, publishes to stores or mutates production without explicit owner approval. If a dependency or provider gate fails, record an ADR and a fallback; never silently drop a requirement.

---

## 19. Implementation plan and release gates

Phases are a development order, not a schedule; there are no date commitments. All six surfaces reach GA together; from the first vertical slice every feature is built and tested on all surfaces, prioritizing Web → iOS → Android → macOS → Windows → Linux when effort must be sequenced.

### 19.1 P0 feasibility gates

| Gate | Question to answer with evidence | Fallback if it fails |
|---|---|---|
| G-01 Shells | Does one build of the client run in browser, Electron and Capacitor (iOS + Android) and meet mobile scroll and start-up budgets? | Performance work within the single codebase; ADR + owner decision before any native code |
| G-02 Local store | SQLite WASM + FTS5 + OPFS on all six surfaces (incl. iOS and Android web views), encryption approach, Turkish tokenization, quota behavior | Maintained native SQLite plugin behind `LocalStore` on the failing surface |
| G-03 HTML reader | Sandboxed rendering fidelity and safety on the golden corpus on every surface | Stricter simplification mode + "open original" action |
| G-04 Composer | Rich text editor with paste hygiene, IME, RTL, inline images, large quoted threads within latency budget | Alternative editor library |
| G-05 Provider engine | IMAP/SMTP + JMAP against Gmail (app password, Gmail extensions), Outlook.com and Microsoft 365 (XOAUTH2), iCloud, Yahoo, Fastmail, Stalwart; connection-scale test | Preset-specific limitations documented; preset removed from launch if unusable |
| G-06 Decision model | Bake-off on the English + Turkish email benchmark: quality, calibration, latency, cost, license | Fine-tune path (§10.2); launch language list reduced with conservative fallback |
| G-07 Push | Web Push, APNs, FCM from the backend; self-hosted relay design | Degraded background notifications documented per surface |
| G-08 Provider sign-in | Microsoft Entra registration live; Gmail app-password guided flow usability tested | Microsoft presets postponed; improved guidance |
| G-09 Stores and signing | Capacitor apps acceptable to stores; signing/notarization pipelines for five packaged targets | Additional native-capability integration via existing plugins |
| G-10 License | Final license text, CLA and dependency audit | — (blocks making the repository public) |

### 19.2 Phases

| Phase | Work | Exit gate |
|---|---|---|
| P0 Feasibility | G-01 … G-10 spikes | ADRs with pass/fail evidence; no hidden blocker |
| P1 Foundation | Monorepo, contracts, tenancy schema and authorization, auth, credential vault, fake provider, local store, sync/action protocol, basic inbox and compose on all surfaces | Offline round-trip with fake provider; security boundary and cross-tenant tests |
| P2 Providers | IMAP/SMTP and JMAP adapters, presets, connection manager, initial/delta sync, drafts/send, multi-account | Live contract suites green for all launch presets |
| P3 Smart mail | Decision engine, taxonomy, importance, natural-language boxes, Screener, overrides, "possibly missed", push | Quality/latency review (EN + TR); virtual boxes never mutate provider |
| P4 Product UX | Unified inbox, search, attachments, keyboard and gestures, snooze/schedule/follow-up, accessibility, settings, localization | Six-surface user journeys; capability matrix |
| P5 AI + agents | Context representations, AI Gateway/BYOK, credits, AI features, REST/MCP/webhooks, approval queue | AI eval, injection suite, scope/security review, credit integrity |
| P6 Hosting + commerce | Self-host compose, custom server address, billing, plan limits, trial, store packages, installers | Fresh self-host works with official apps; billing and store sandboxes |
| P7 Hardening + beta | Load/chaos/benchmarks, privacy deletion, penetration test, accessibility audit, staged beta | E01–E20 passed or explicitly approved exceptions; no critical vulnerability |
| P8 GA | Signed releases on all six surfaces, docs, status and incident runbooks, support, staged rollout | Store approvals, production monitoring, rollback ready |
| Post-MVP | Daily brief, calendar awareness, policy-bound auto-send, team UI, SSO/SCIM, Workspace organization onboarding, Team plan | Separate plans and gates |

### 19.3 First ADRs

- `ADR-001` Single client codebase: React/TypeScript, Electron and Capacitor shells, adapter interfaces, mobile performance evidence.
- `ADR-002` Local store: SQLite WASM/OPFS, FTS tokenizer, encryption and key lifecycle per surface.
- `ADR-003` HTML reader sandbox, two-pass sanitization and image proxy.
- `ADR-004` Composer library.
- `ADR-005` Server-side sync ownership, no-body-persistence proof, credential vault.
- `ADR-006` Canonical message IDs, threading, draft and sync protocol.
- `ADR-007` PostgreSQL jobs/outbox and at-least-once consistency; connection-manager leasing.
- `ADR-008` Decision model selection, benchmark corpus, licenses, serving runtime.
- `ADR-009` Provider presets and authentication methods (Gmail app password, Microsoft XOAUTH2, organization-owned OAuth client).
- `ADR-010` Tenancy, roles, grants, policy engine, audit.
- `ADR-011` API contracts, scopes, event schemas, approval and automation safety.
- `ADR-012` Billing, credits and plan entitlements.
- `ADR-013` Self-hosted push relay and custom-server behavior per surface.
- `ADR-014` Project license text, CLA, dependency policy.
- `ADR-015` Metadata retention, deletion, backup and data region.

---

## 20. Decision log, open items and risks

### 20.1 Owner decisions (confirmed 1 December 2026)

| # | Decision |
|---|---|
| D-01 | Positioning: one AI-native client for all accounts; source-available, self-hostable, auditable agent gateway |
| D-02 | Global, English-first; Turkish first-class from day one |
| D-03 | Brand must be short, memorable, with an available exact-match .com (not yet selected) |
| D-04 | All mail is synchronized through the backend; classification is standardized, built in and free |
| D-05 | An account on a backend is mandatory; no serverless or accountless mode; custom server address is the only alternative to the official cloud |
| D-06 | One client codebase for all platforms; no per-platform native feature code |
| D-07 | Desktop shell is Electron |
| D-08 | Web client is in MVP with a server address control; default official cloud; custom address cached |
| D-09 | All surfaces launch together; priority Web → iOS → Android → macOS → Windows → Linux |
| D-10 | No AI or model workload on client devices |
| D-11 | Classification: one small open decision model on the backend; no LLM; no rule-based routing; multilingual or trainable |
| D-12 | No external legal opinion will be commissioned |
| D-13 | Agents use only this product's MCP/REST; no Google MCP |
| D-14 | Providers: IMAP/SMTP and JMAP only |
| D-15 | Gmail is connected over IMAP without pursuing Google company verification in MVP (app password) |
| D-16 | MVP automation is draft-only; auto-send later with fixed template + recipient allowlist |
| D-17 | MVP AI: summary, reply draft, translate, AI search; daily brief and calendar awareness post-MVP |
| D-18 | Screener in MVP, default off |
| D-19 | Out of scope: mail hosting, chat, CRM, general agent, full calendar product |
| D-20 | Pricing: Free / Pro ~$12 / AI ~$25 / Team per user |
| D-21 | BYOK free on every plan |
| D-22 | One project-wide license: free for personal and internal business use, no commercial productization |
| D-23 | Enterprise tenancy schema and API in MVP without UI |
| D-24 | First enterprise target: Google Workspace |
| D-25 | Blueprint is a single English Markdown file containing every decision and diagram |

### 20.2 Items awaiting owner confirmation or measurement

| Item | Status | Default until resolved |
|---|---|---|
| Brand name, .com domain, trademark | [TBD] | Neutral codename; no domain purchase by anyone but the owner |
| Plan entitlements (Free 2 mailboxes, 3 custom boxes; Pro unlimited with soft cap; annual −20%; 7-day AI trial) | [PROPOSED] | As in §2.1, config-driven |
| Exact prices, store price tiers, payment vendor | [TBD] | ~12 / ~25 USD; verify competitor pricing on official pages |
| Exact license text (Sustainable Use class vs PolyForm Shield) and CLA wording | [PROPOSED], gate G-10 | Repository stays private until fixed |
| Mobile shell = Capacitor | [DESIGN], gate G-01/G-09 | Capacitor |
| Local store on mobile web views | Gate G-02 | WASM first, native SQLite plugin fallback |
| Decision model choice, thresholds, launch language list | Gate G-06 | Candidate bake-off; conservative needs-review fallback |
| Offline cache defaults (30 days web/mobile, 90 days desktop) | [PROPOSED] | User-changeable |
| Official cloud region (single EU region) | [PROPOSED] | EU |
| Managed AI credits, rate limits, fair use | [TBD] | Configurable; no invented entitlement |
| Retention numbers, deletion SLA | [PROPOSED] | §9.2 |
| Optional verified Google OAuth client ("Sign in with Google") | Not planned; owner decision | App password only |
| Microsoft publisher verification for work/school tenants | [TBD] | Personal accounts first; admin-consent guidance |
| Team plan price and packaging | [TBD], post-MVP | — |
| Self-hosted mobile push relay | Gate G-07 | Capability flag; degraded mode documented |
| SLA, support model, infra topology and budget | [TBD] | Measure in pilot; no unverified SLA |

### 20.3 Risk register

| Risk | Type | Handling |
|---|---|---|
| Provider terms, data-protection law and AI-vendor terms are not externally reviewed (D-12) | **[RISK-ACCEPTED]** | Owner responsibility; conservative technical defaults (minimization, transient processing, consent) |
| Gmail depends on app passwords, which Google labels "not recommended", needs 2-Step Verification and can be blocked by Workspace admins or withdrawn | **[RISK-ACCEPTED]** | Guided flow; organization-owned OAuth client for Workspace; optional verified-client track available |
| No Microsoft Graph: tenants with IMAP or SMTP AUTH disabled cannot be fully served | **[RISK-ACCEPTED]** | Honest capability errors and admin guidance |
| Backend stores full-mailbox credentials for every user | High | Vault design §14.2, penetration test, least privilege, self-hosting option |
| One web codebase must feel native on phones | High | Gates G-01, G-02; performance budgets as release blockers |
| XSS in the shared client would affect every surface | High | CSP, sandboxed reader, Electron hardening, security tests |
| IMAP sync correctness across providers and scale of long-lived connections | High | Stalwart in CI, live contract suites, chaos tests, connection-manager leasing |
| Zero-shot decision-model quality, especially Turkish and the importance task | High | Gate G-06, fine-tune path, needs-review fallback, "possibly missed" view |
| Important false negatives damage trust | High | Conservative thresholds, explanations, overrides, safety-net view |
| Free-tier cost (connections + inference for every mailbox) | Medium | Capacity model, measured go/no-go, mailbox-based entitlements |
| Source-available license reduces community adoption and blocks GPL-family dependencies | Medium | Clear terminology, permissive-only dependency policy, CLA |
| Store rejection of web-view-based mobile apps | Medium | Gate G-09; real native capabilities via plugins |
| Prompt injection through email content | High | §11.5 controls; draft-only MVP; approvals |
| Simultaneous six-surface launch multiplies QA and release work | Medium | One codebase, one test suite on all surfaces, CI matrix from the first commit |

Competitor stacks and model-card numbers are reference points, not proof of this implementation. No independent benchmark has been executed for this document.

---

## 21. References

Re-verify every link and policy at implementation and at launch. Links are references, not copied text.

- **R1** IMAP4rev2 RFC 9051 — https://www.rfc-editor.org/rfc/rfc9051 ; IMAP4rev1 RFC 3501 — https://www.rfc-editor.org/rfc/rfc3501
- **R2** CONDSTORE/QRESYNC RFC 7162 — https://www.rfc-editor.org/rfc/rfc7162 ; IDLE RFC 2177 — https://www.rfc-editor.org/rfc/rfc2177 ; MOVE RFC 6851 — https://www.rfc-editor.org/rfc/rfc6851 ; UIDPLUS RFC 4315 — https://www.rfc-editor.org/rfc/rfc4315
- **R3** SMTP RFC 5321 — https://www.rfc-editor.org/rfc/rfc5321 ; message format RFC 5322 — https://www.rfc-editor.org/rfc/rfc5322 ; submission RFC 6409 — https://www.rfc-editor.org/rfc/rfc6409 ; automatic responses RFC 3834 — https://www.rfc-editor.org/rfc/rfc3834 ; one-click unsubscribe RFC 8058 — https://www.rfc-editor.org/rfc/rfc8058
- **R4** JMAP Core/Mail RFC 8620 / 8621 — https://www.rfc-editor.org/rfc/rfc8620 ; https://www.rfc-editor.org/rfc/rfc8621
- **R5** Google restricted-scope verification — https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification ; security assessment — https://support.google.com/cloud/answer/13465431 ; app passwords — https://support.google.com/accounts/answer/185833
- **R6** Google API Services User Data Policy — https://developers.google.com/terms/api-services-user-data-policy (relevant only to the optional Google OAuth track)
- **R7** Microsoft: authenticate IMAP/POP/SMTP with OAuth — https://learn.microsoft.com/en-us/exchange/client-developer/legacy-protocols/how-to-authenticate-an-imap-pop-smtp-application-by-using-oauth
- **R8** Electron documentation and security checklist — https://www.electronjs.org/docs/latest/ ; https://www.electronjs.org/docs/latest/tutorial/security
- **R9** Capacitor documentation — https://capacitorjs.com/docs
- **R10** SQLite WASM — https://sqlite.org/wasm ; WAL — https://sqlite.org/wal.html ; FTS5 — https://sqlite.org/fts5.html
- **R11** DOMPurify — https://github.com/cure53/DOMPurify
- **R12** Web Push RFC 8030 — https://www.rfc-editor.org/rfc/rfc8030 ; VAPID RFC 8292 — https://www.rfc-editor.org/rfc/rfc8292
- **R13** APNs token-based connection — https://developer.apple.com/documentation/UserNotifications/establishing-a-token-based-connection-to-apns ; FCM server — https://firebase.google.com/docs/cloud-messaging/server
- **R14** Apple App Review Guidelines — https://developer.apple.com/app-store/review/guidelines/ ; Google Play Developer Program Policy — https://support.google.com/googleplay/android-developer/answer/18265346
- **R15** MCP specification — https://modelcontextprotocol.io/specification/ ; OWASP MCP security cheat sheet — https://cheatsheetseries.owasp.org/cheatsheets/MCP_Security_Cheat_Sheet.html
- **R16** GLiNER2.5-Decide model card — https://huggingface.co/fastino/GLiNER2.5-Decide ; GLiNER2.5-multi-Decide — https://huggingface.co/fastino/GLiNER2.5-multi-Decide ; ONNX Runtime — https://onnxruntime.ai/docs/
- **R17** PolyForm Shield 1.0.0 — https://polyformproject.org/licenses/shield/1.0.0 ; Sustainable Use License (published by n8n; locate and verify the canonical text before adoption)
- **R18** Stalwart mail server (CI reference server for IMAP/JMAP) — https://stalw.art
- **R19** Internal: "Competitive and technology research for Blueprint v2.0", December 2026 (competitor profiles, pricing, provider constraints)
- **R20** Internal: Blueprint v1.0, 1 December 2026 (superseded)

---

**Final product principle:** A familiar, professional email experience on every device from one codebase; one trustworthy, built-in decision model that treats every mailbox the same; source you can read and a backend you can run yourself. The backend provides synchronization and intelligence, not a new mailbox. The user's email stays under the user's control.
