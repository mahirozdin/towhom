# Vision and scope

> Last updated: 2026-12-26 — P22.06, P0.09
> Source: blueprint header block, §0.2 (removed list), §1.1–§1.6, final product principle · Owner of: what ToWhom is, who it is for, what the MVP contains and what it deliberately does not

## Document status

| Field | Value |
|---|---|
| Source version | Blueprint v2.0 (frozen at [`../blueprint/email-client-blueprint-v2.0.md`](../blueprint/email-client-blueprint-v2.0.md); never edited, I-17) |
| Decision date | 1 December 2026 |
| Supersedes | Blueprint v1.0 (1 December 2026) |
| Status | Product scope confirmed by owner; technical validation (Feasibility gates G-01…G-10, blueprint P0) and implementation pending — see [implementation plan](../reference/implementation-plan.md) |
| Brand | **ToWhom** — owner decision 2026-12-03, [ADR-0017](../adr/0017-brand-towhom-and-public-repository.md). The exact-match .com domain and trademark are still open ([open items](../reference/open-items.md)). The blueprint's former working codename was "Email Client". |
| Purpose | The living docs under `docs/` are the single product and technical reference for the owner and for every engineer or coding agent working on ToWhom; the frozen blueprint is their source. These documents are not working software and contain no measured benchmark. |

<sub>Blueprint header block</sub>

## Product thesis

**[DECISION] Positioning:** *One fast, AI-native email client for all of your accounts — open source, self-hostable, and an auditable gateway for AI agents.* ([D-01](../reference/decisions.md); "open source" replaces the blueprint's "source-available" since the owner chose AGPL-3.0-only — [ADR-0014](../adr/0014-license-cla-dependency-policy.md))

Email is a deliberate, formal, asynchronous medium. Subject, salutation, To/CC/BCC, threads, attachments, archive, working hours, the freedom not to answer immediately and universal interoperability are preserved. There are no chat bubbles, typing indicators, online presence or forced read receipts. ToWhom gives humans and AI agents email capability; it does not take over their general-purpose work.

### Why this position is defensible

From the December 2026 competitive research ([R19](../reference/references.md)):

- Premium AI clients (Superhuman, Shortwave) support only Gmail and Microsoft 365 and exclude generic IMAP. Notion Mail shut down (22 Sep 2026); Zero/0.email pivoted to an assistant (Orchid). No mature product combines *all providers + AI + self-hosting + open source*.
- Platform owners (Gmail AI Inbox, Outlook Copilot) made summaries, drafting and prioritization free and default inside their own clients. Differentiation is therefore not "AI writes a summary" but: the same trustworthy triage across every account, user-owned data, explainable importance, and a policy-controlled agent gateway.
- Every commercially successful cross-platform client in the research (Superhuman, Shortwave, Missive, Front, Spark desktop) uses web technology for the UI because an email client must render HTML anyway.

Competitor facts are reference points from that research and must be re-verified before being quoted externally ([conventions](../development/conventions.md)).

<sub>Blueprint §1.1</sub>

## Target users

| Persona | Core need | Success signal |
|---|---|---|
| Founder / entrepreneur | Several company and personal mailboxes, customers, critical service alerts | No missed important mail; short inbox scan time |
| Busy professional | Reliable search, reply, follow-up, scheduling | Fewer clicks; fast drafts and replies |
| Developer / agent user | Programmatic access, machine-readable email, events | Less integration work; low token usage |
| Privacy / self-hosting user | Data stays on own infrastructure; no vendor lock-in | Product fully usable without the official cloud |
| (Post-MVP) Team / organization | Shared mailboxes, delegation, admin policy, audit | Admin can onboard a domain and control AI/agent policy |

**[DECISION]** MVP targets individual professionals and founders. Teams and enterprises are post-MVP, but tenancy, authorization, audit and policy are designed for them from the first migration ([tenancy model](../architecture/data-model.md); I-09).

<sub>Blueprint §1.2</sub>

## Market and language

**[DECISION] Market and language:** global, English-first. Turkish is a first-class second language from day one: UI localization, search tokenization and classification quality are release-gated for both languages ([D-02](../reference/decisions.md); UI strings: I-14; classification quality: gate G-06 in the [implementation plan](../reference/implementation-plan.md)).

<sub>Blueprint §1.2</sub>

## MVP scope — [DECISION]

- **Six surfaces launched together:** Web, iOS, Android, macOS, Windows, Linux. Build and QA priority, if anything must be sequenced: Web → iOS → Android → macOS → Windows → Linux. ([D-09](../reference/decisions.md))
- **One client codebase** (TypeScript/React). No Swift, Kotlin, Java, C#, C++ or Dart feature code. Shells: browser, Electron, Capacitor. (I-01; [client architecture](../architecture/client.md))
- **Providers:** generic IMAP + SMTP submission, and JMAP Mail + submission. Gmail, Google Workspace, Outlook.com, Microsoft 365, iCloud, Yahoo, Fastmail and others are connected through these two protocol families using provider presets ([providers](../architecture/providers.md); I-04).
- **Server-synced:** every connected mailbox is synchronized by a backend (official cloud or self-hosted). The client never connects to a mail provider directly. (I-03; [sync](../architecture/sync.md))
- **Account required:** the user always signs in to a backend. The sign-in screen has a server address control ([ADR-0035](../adr/0035-onboarding-four-steps.md)). Empty = official cloud. A custom address is remembered locally and all data and connections then go exclusively to that server. (I-12; [custom server address](../self-hosting/deployment.md))
- **Unified Inbox**, default landing view **Important**, virtual smart boxes, natural-language custom boxes, Screener (default off), local search, user-controlled offline cache, professional compose, snooze, scheduled send, follow-up / awaiting reply, command palette, keyboard-first UX. ([UX](ux.md), [smart boxes](smart-boxes.md))
- **Built-in free classification** on the backend, 24/7, including while all devices are off, with push delivery attempts. (I-05; [decision engine](../architecture/decision-engine.md))
- **AI features (MVP):** thread summary, reply draft, compose/rewrite, translate, AI search. All AI output is a draft or a read-only answer; nothing is sent automatically. (I-08; [AI gateway](../architecture/ai-gateway.md))
- **BYOK** (bring your own model API key) free on every plan; managed AI credits on the AI plan. ([commercial model](commercial-model.md))
- **REST API, MCP server, webhooks** on every plan with plan-based rate limits. (I-11; [REST](../api/rest.md), [MCP](../api/mcp.md), [webhooks](../api/webhooks.md))
- **Self-hosting** of the full backend with no feature or usage limits. ([deployment](../self-hosting/deployment.md))
- **Enterprise-ready schema and API** (organization, team, role, shared-mailbox grants, policy, audit) present without UI. (I-09; [data model](../architecture/data-model.md))

<sub>Blueprint §1.3</sub>

## Post-MVP roadmap

Not MVP commitments.

| Horizon | Items |
|---|---|
| Post-MVP | Daily brief (morning/evening), calendar awareness (read availability, extract invitations, propose times), policy-bound auto-send (fixed template + recipient allowlist), team UI (shared inbox, assignment, internal comments), SSO/SCIM, admin console, Google Workspace organization onboarding ([providers — Google Workspace](../architecture/providers.md)), Team plan |
| 5-year vision (2027–2031) | Agent-sender recognition and a separate agent mail lane, a delegated "proxy inbox" for the user's own agent, voice brief, enterprise policy engine (DLP, data region, per-tenant KMS), agent identity standards as they mature |

Auto-send rules: [automation](../architecture/automation.md).

<sub>Blueprint §1.4</sub>

## Out of scope — [DECISION]

Own mailbox/mail hosting, domain email sales, operating an SMTP MTA, a new mail protocol, chat/Slack-like product, CRM, project management, general-purpose agent runtime, web research or purchasing agents, full calendar product, any model inference on client devices (I-02), LLM-based classification (I-05), advertising, sale of user email data. ([D-19](../reference/decisions.md))

<sub>Blueprint §1.5</sub>

## Removed from the product

Removed from the product and must not be reintroduced without an owner decision (recorded as an ADR):

| Removed item | Enforced by |
|---|---|
| Flutter client | I-01 |
| Rust client core | I-01 |
| Gmail REST API adapter | I-04 |
| Microsoft Graph adapter | I-04 |
| On-device model inference of any kind | I-02 |
| LLM-based classification | I-05 |
| Hand-written rule-based classification/routing | I-05 |
| Serverless/accountless client mode | I-12 |
| Google Workspace MCP integration | I-04, I-11 |
| Own mail hosting/MTA | [Out of scope](#out-of-scope--decision) |
| Chat product | [Out of scope](#out-of-scope--decision) |
| CRM | [Out of scope](#out-of-scope--decision) |
| General-purpose agent runtime | [Out of scope](#out-of-scope--decision) |
| Full calendar product | [Out of scope](#out-of-scope--decision) |

<sub>Blueprint §0.2</sub>

## Success metrics — [TARGET]

Activation (account connected and first readable inbox), D7/D30 retention, Important false-negative rate, user override burden, time spent scanning the inbox, search and open p95, sync lag, crash-free sessions, paid conversion, churn, free-user variable cost, AI gross margin.

- Telemetry is opt-in and minimal; no mail content, subject or sender is collected (I-15; [privacy](../security/privacy-compliance.md)).
- Any performance claim against competitors requires a reproducible benchmark on the same corpus and device; nothing is marketed as "faster than X" before it is measured ([performance budget](../benchmarks/performance-budget.md)).

<sub>Blueprint §1.6</sub>

## Final product principle

A familiar, professional email experience on every device from one codebase; one trustworthy, built-in decision model that treats every mailbox the same; source you can read and a backend you can run yourself. The backend provides synchronization and intelligence, not a new mailbox. The user's email stays under the user's control.

<sub>Blueprint, final line</sub>
