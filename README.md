<img src="assets/icon.svg" width="64" height="64" alt="ToWhom logo">

# ToWhom

One fast, AI-native email client for all of your accounts — open source, self-hostable, and an auditable gateway
for AI agents.

> **Status: pre-alpha.** The backend, the web client and the desktop app work together and can be
> [self-hosted](docs/self-hosting/deployment.md). Their acceptance steps passed on a real Gmail account on 2026-12-29, on
> the web and on the Linux desktop ([record](docs/quality/live-acceptance.md)). Not there yet: the decision model, so the
> Important view stays hidden; mobile apps tried on a device; a published release. Do not make it your only mail client.
> The text below describes what ToWhom is designed to be.

## What ToWhom is

ToWhom is a planned **open-source AI email client** that brings all of your mailboxes into one **unified inbox**. It will
connect to any provider over standard protocols — **IMAP/SMTP and JMAP** — so Gmail, Google Workspace,
Outlook.com, Microsoft 365, iCloud Mail, Yahoo Mail and Fastmail are reached through provider presets on those
two protocol families, alongside any other IMAP or JMAP server. A built-in decision model sorts mail into an
**Important** view and smart boxes, and AI features (summaries, reply drafts, rewrite, translation, AI search)
are designed to produce drafts and answers — never to send on their own.

It is also designed for **agentic email**: AI agents reach your mail only through ToWhom's own **MCP server**,
REST API and webhooks, under scoped grants, policy checks and per-action approval.

ToWhom is a **self-hosted email client** option as much as a hosted service: the same backend runs on the
official cloud or on your own server with no feature limits. The client is one **TypeScript/React** codebase
for the **web**, **desktop** (macOS, Windows and Linux via **Electron**) and **mobile** (iOS and Android via
**Capacitor**); the backend is written in **Rust**.

## Principles

- **Your provider stays the source of truth.** ToWhom is a client and a sync hub, not a new mailbox: it sells
  no address, hosting or mail server, and classification never moves, labels or deletes mail at the provider.
- **Server-synced, with transient body processing.** A backend syncs every mailbox so classification works
  24/7, even with all devices off. Message bodies, attachments and AI prompts are processed in memory and never
  stored on the backend. This is **not end-to-end encryption**, and ToWhom does not claim it; if you do not
  trust an operator, self-host.
- **One built-in decision model, free on every plan.** Classification uses one small open-weights model on the
  backend — no LLM and no hand-written rules — with the same model and quality for every user. Your mail is
  never used to train it.
- **Drafts, not auto-send.** In the first release nothing is sent, deleted, moved or archived without a human
  action.
- **Agents through a policy-controlled gateway.** MCP and REST share one authorization layer with the app;
  sending, new recipients and destructive changes need a high-risk scope and your approval.
- **Self-hostable with no feature limits.** Bring your own AI key (BYOK) or configure your own provider; a
  self-hosted instance never depends on the official cloud.
- **English and Turkish are first-class** from day one — in the interface, in search and in classification
  quality.

## Planned surfaces and stack

| Part | Planned technology |
|---|---|
| Web | Browser and installable PWA |
| Desktop | Electron for macOS, Windows and Linux |
| Mobile | Capacitor for iOS and Android |
| Client | One TypeScript/React codebase; local SQLite (WASM) cache with full-text search |
| Backend | Rust (Axum, Tokio), PostgreSQL |
| Mail protocols | IMAP + SMTP submission, JMAP |
| Classification | One small open-weights decision model on the backend (selection pending a feasibility gate) |
| Agent access | REST API (OpenAPI), MCP server, signed webhooks |
| Self-hosting | OCI images with Docker Compose |

Several of these choices are confirmed only after feasibility gates; see the
[implementation plan](docs/reference/implementation-plan.md).

## Roadmap

Development runs in phases, with no date commitments: **Feasibility** → **Foundation** → **Providers** →
**Smart mail** → **Product UX** → **AI + agents** → **Hosting + commerce** → **Hardening + beta** → **GA**,
followed by **Post-MVP** work (daily brief, calendar awareness, policy-bound auto-send, team features, SSO/SCIM).
The task-level plan is in [TODO.md](TODO.md); gates and phases are explained in
[docs/reference/implementation-plan.md](docs/reference/implementation-plan.md).

## Documentation

- [Documentation map](docs/README.md) — where every topic lives
- [ARCHITECTURE.md](ARCHITECTURE.md) — boundaries, rules and the ADR index
- [Architecture Decision Records](docs/adr/README.md)
- [Frozen product blueprint v2.0](docs/blueprint/email-client-blueprint-v2.0.md) — the original design reference

## Self-hosting

Self-hosting the full backend with Docker Compose is planned, together with a server address field on the
sign-in screen of every official app so they can connect to your own instance. Nothing is deployable yet. See
[docs/self-hosting/deployment.md](docs/self-hosting/deployment.md).

## License

ToWhom is open source under the GNU Affero General Public License v3.0 (`AGPL-3.0-only`). Copyright © 2026
BUBIAPPS BILGI TEKNOLOJILERI ARGE LTD. STI. See [LICENSE](LICENSE) and [NOTICE](NOTICE). The name "ToWhom" and
the logo are trademarks and are not licensed by the AGPL. Details, including what the AGPL requires when you
offer a modified version as a network service: [docs/self-hosting/licensing.md](docs/self-hosting/licensing.md).

## Contributing

Feedback on the blueprint and the documents is welcome through issues and discussions. Contributions are
accepted under `AGPL-3.0-only`; the contributor agreement question (CLA, DCO or none) is still open, so external
pull requests cannot be merged yet. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

Please report vulnerabilities privately; see [SECURITY.md](SECURITY.md).
