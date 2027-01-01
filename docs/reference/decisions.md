# Decisions

> Last updated: 2026-12-29 — P24.00, P17.03
> Source: blueprint §0.1, §0.3, §20.1 · Owner of: the tag legend, the owner decision log (D-01…D-25 and later) and what changed from blueprint v1.0

## Tag legend

| Tag | Meaning |
|---|---|
| **[DECISION]** | Confirmed by the owner. Must be preserved in implementation. Changing it requires an explicit owner decision recorded as an ADR. |
| **[DESIGN]** | Technical contract proposed by this blueprint. Implement unless a prototype proves it wrong; deviations need an ADR. |
| **[PROPOSED]** | A default chosen by the blueprint author because the owner's answers left a gap. Implement as a config-driven default; owner may change it without architectural impact. |
| **[TARGET]** | Performance, quality or cost target to be measured. Not an achieved result. |
| **[GATE]** | Must be resolved before the related feature ships to production. |
| **[TBD]** | No owner decision or measurement yet. Numeric limits live in configuration. |
| **[RISK-ACCEPTED]** | A known risk the owner explicitly chose to accept without mitigation work. Tracked in the [risk register](risks.md), not a release gate. |

<sub>Blueprint §0.1</sub>

## Owner decisions (confirmed 1 December 2026)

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

The name part of D-03 is resolved by the 2026-12-03 decision below; the exact-match .com remains open
([open items](open-items.md)).

<sub>Blueprint §20.1</sub>

## Owner decisions after the blueprint

| Date | Decision | Record |
|---|---|---|
| 2026-12-03 | Product name **ToWhom** (resolves the name part of D-03) | [ADR-0017](../adr/0017-brand-towhom-and-public-repository.md) |
| 2026-12-03 | Repository public from day one at `github.com/mahirozdin/towhom` under AGPL-3.0-only, license fixed before publication (supersedes the blueprint default "repository stays private until fixed") | [ADR-0017](../adr/0017-brand-towhom-and-public-repository.md) |
| 2026-12-03 | License: **AGPL-3.0-only** for the whole repository, copyright holder BUBIAPPS BILGI TEKNOLOJILERI ARGE LTD. STI.; ToWhom is described as open source. Supersedes D-22 and the wording "source-available" in D-01; contributor agreement (CLA / DCO / none) still open (G-10 remainder, M04) | [ADR-0014](../adr/0014-license-cla-dependency-policy.md) |
| 2026-12-03 | CI is self-hosted and manually dispatched; the local K2 run (`verify:batch` + `verify:smoke`) is the merge gate | [ADR-0018](../adr/0018-ci-self-hosted-manual-local-merge-gate.md) |
| 2026-12-03 | CI runner location: this development machine (M01) | [ADR-0018](../adr/0018-ci-self-hosted-manual-local-merge-gate.md) |
| 2026-12-29 | KR46: folders and filters of the user live in ToWhom, cover every account and work without a decision model. The app opens in **Primary** on every server: the inbox without what pinned folders take. At most 8 folders are pinned. Replaces Important and All Inbox as start view | [ADR-0037](../adr/0037-user-folders-and-filters.md), [ADR-0030](../adr/0030-start-view-without-decision-model.md) |
| 2026-12-29 | KR47: after a move, choosing a permanent option widens the same panel; no second window opens | [folders](../product/folders.md#moving-a-message) |
| 2026-12-29 | KR48: a message moved by hand into an unpinned folder leaves Primary | [folders](../product/folders.md#what-a-folder-can-contain) |
| 2026-12-29 | KR49: a message that matches the filters of two folders shows in both; folders have no order of precedence | [ADR-0037](../adr/0037-user-folders-and-filters.md) |
| 2026-12-29 | KR50: mail that a filter brings into an unpinned folder also shows in Primary, with the folder's name | [folders](../product/folders.md#what-a-folder-can-contain) |
| 2026-12-29 | KR51: Gmail's inbox tabs are read as a fact from the provider, after a read-only measurement on the owner's account; Promotions, Social and Updates are offered as ready folders | [ADR-0038](../adr/0038-gmail-tabs-as-provider-facts.md) |
| 2026-12-20 | KR45: an offline sign-out (organization unknown) also wipes an unrecorded local profile from before the server stamp even when it holds an unsent draft, a queued send or an outbox action — it cannot be tied to a server, so the sign-out wipe wins; an unsent draft of another server on such an old profile can be lost. A stamped profile of another server with such work stays | [ADR-0002](../adr/0002-local-store.md), [sync](../architecture/sync.md) |
| 2026-12-18 | KR44: account deletion by the owner of a team organization that still has other active or invited members is refused (`DELETE /v1/me` → `409 owner_of_team`): they remove the other members first, so nobody's data is lost (MVP has no ownership transfer; a transfer path comes with it). A personal or single-member team organization is erased whole; from other organizations only the membership is removed | [ADR-0015](../adr/0015-retention-deletion-backup-region.md) |
| 2026-12-17 | KR42: the one-time admin bootstrap credential is a first-sign-in claim — a fresh instance refuses every sign-in until the first one that presents the code generated at first start (hash only, shown once); that person becomes the instance admin, then the identity provider's users sign in freely | [ADR-0013](../adr/0013-self-hosted-push-relay-custom-server.md), [deployment](../self-hosting/deployment.md#admin-bootstrap-code) |

## What changed from v1.0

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
| License | Client Apache-2.0, backend AGPL-3.0 | **One project-wide source-available license**: free for personal and internal business use, no commercial productization (superseded by [ADR-0014](../adr/0014-license-cla-dependency-policy.md): AGPL-3.0-only) |
| Legal review | Hard gates on provider/legal review | Owner declined external legal opinion: provider-terms risks are **[RISK-ACCEPTED]** |
| Language | Turkish document | English document |

<sub>Blueprint §0.3</sub>
