# Implementation plan and release gates

> Last updated: 2026-12-29 — P24.00, P20.00, P3.08
> Source: blueprint §19 (intro, §19.1–§19.3) · Owner of: feasibility gates G-01…G-10, the blueprint phase plan, the blueprint phase → TODO.md phase mapping and the first ADRs

Phases are a development order, not a schedule; there are no date commitments. All six surfaces reach GA
together; from the first vertical slice every feature is built and tested on all surfaces, prioritizing
Web → iOS → Android → macOS → Windows → Linux when effort must be sequenced.

The blueprint's phases are coarser than the phases P0…P27 in [`TODO.md`](../../TODO.md). Blueprint phase
numbers appear in this document only in columns labelled "Blueprint phase"; elsewhere phases are referred to
by name or by gate ID.

<sub>Blueprint §19</sub>

## Feasibility gates

Answered during the Feasibility phase with evidence recorded in the gate's ADR and in `docs/benchmarks/`
(spikes under `spikes/<gate-id>/`).

| Gate | Question to answer with evidence | Fallback if it fails | Outcome (feasibility exit, 2026-12-09) | ADR |
|---|---|---|---|---|
| G-01 Shells | Does one build of the client run in browser, Electron and Capacitor (iOS + Android) and meet mobile scroll and start-up budgets? | Performance work within the single codebase; ADR + owner decision before any native code | **pass**: one build on browser, Electron, Capacitor Android and macOS Electron; Android warm start and macOS budgets met. Android scroll frame budget failed on the software-GPU emulator only (not a device verdict; fallback if a device also fails: performance work in the single codebase). iOS **pending MV-01**, device scroll budget **pending MV-07** | [0001](../adr/0001-single-client-codebase.md) |
| G-02 Local store | SQLite WASM + FTS5 + OPFS on all six surfaces (incl. iOS and Android web views), encryption approach, Turkish tokenization, quota behavior | Maintained native SQLite plugin behind `LocalStore` on the failing surface | **pass** on Chromium, Firefox, Electron, Android WebView (tokenizer 44/44, encrypted store); iOS **pending MV-01** | [0002](../adr/0002-local-store.md) |
| G-03 HTML reader | Sandboxed rendering fidelity and safety on the golden corpus on every surface | Stricter simplification mode + "open original" action | **pass** on Chromium, Firefox, WebKitGTK, Electron (0/31 escapes, 0 fuzz violations); iOS **pending MV-01** | [0003](../adr/0003-html-reader-sandbox.md) |
| G-04 Composer | Rich text editor with paste hygiene, IME, RTL, inline images, large quoted threads within latency budget | Alternative editor library | TipTap **fail** (large-document latency on WebKit) → fallback Lexical adopted, **pass** on four engines; iOS **pending MV-01** | [0004](../adr/0004-composer-library.md) |
| G-05 Provider engine | IMAP/SMTP + JMAP against Gmail (app password, Gmail extensions), Outlook.com and Microsoft 365 (XOAUTH2), iCloud, Yahoo, Fastmail, Stalwart; connection-scale test | Preset-specific limitations documented; preset removed from launch if unusable | **pass** against Stalwart (IMAP/SMTP, JMAP, connection scale ≈ 20.6 KB per idle connection); live presets **pending M05, M06** (P2.04) | [0009](../adr/0009-provider-presets-and-auth.md) |
| G-06 Decision model | Bake-off on the English + Turkish email benchmark: quality, calibration, latency, cost, license | Fine-tune path ([decision engine — candidate models](../architecture/decision-engine.md)); launch language list reduced with conservative fallback | Zero-shot **fail** (no candidate reaches a [TARGET]) and schema-prompted CPU serving **fail** → fallback fine-tune path with fixed heads on ONNX Runtime; licensed set, fine-tune and final verdict **pending M15** (P2.08), reference-server/GPU latency **pending M12**, language list **pending M16** | [0008](../adr/0008-decision-model.md) |
| G-07 Push | Web Push, APNs, FCM from the backend; self-hosted relay design | Degraded background notifications documented per surface | Web Push **pass** (Chromium, Firefox); relay threat analysis and degraded mode done; APNs and FCM **pending M07, M08** (P2.10), relay choice **pending M17** | [0013](../adr/0013-self-hosted-push-relay-custom-server.md) |
| G-08 Provider sign-in | Microsoft Entra registration live; Gmail app-password guided flow usability tested | Microsoft presets postponed; improved guidance | Gmail guided flow built, click-through **pass**; usability **pending MV-02**; Microsoft Entra **pending M05** (P3.01) | [0009](../adr/0009-provider-presets-and-auth.md) |
| G-09 Stores and signing | Capacitor apps acceptable to stores; signing/notarization pipelines for five packaged targets | Additional native-capability integration via existing plugins | Signing dry run **pass** (five targets, unsigned mode, never CI); signed builds and store acceptance **pending M07, M08, M09** (P3.04) | [0001](../adr/0001-single-client-codebase.md) |
| G-10 License | Final license text, CLA and dependency audit | — (blocks making the repository public) | License text **pass** (AGPL-3.0-only, owner 2026-12-03, before the public repository, [ADR-0017](../adr/0017-brand-towhom-and-public-repository.md)); dependency audit **pass** (551 packages, 0 denied); contributor agreement **pending M04** (P3.07) | [0014](../adr/0014-license-cla-dependency-policy.md) |

**Feasibility exit (P3.08, 2026-12-09).** Every gate carries pass, fail + fallback or "pending M..", in this
table and in its ADR's Status line (`docs:check` D7). No hidden blocker: the two failures (G-04 TipTap, G-06
zero-shot and CPU schema-prompt serving) have their blueprint fallback recorded as an ADR decision
([ADR-0004](../adr/0004-composer-library.md), [ADR-0008](../adr/0008-decision-model.md)); everything still open
waits on an owner row in `TODO.md` (M04, M05, M06, M07, M08, M09, M12, M15, M16, M17) or a device check
(MV-01, MV-02, MV-07), and each of those has its fallback in the gate's ADR.

<sub>Blueprint §19.1</sub>

## Blueprint phases

| Blueprint phase | Work | Exit gate |
|---|---|---|
| P0 Feasibility | G-01 … G-10 spikes | ADRs with pass/fail evidence; no hidden blocker |
| P1 Foundation | Monorepo, contracts, tenancy schema and authorization, auth, credential vault, fake provider, local store, sync/action protocol, basic inbox and compose on all surfaces | Offline round-trip with fake provider; security boundary and cross-tenant tests |
| P2 Providers | IMAP/SMTP and JMAP adapters, presets, connection manager, initial/delta sync, drafts/send, multi-account | Live contract suites green for all launch presets |
| P3 Smart mail | Decision engine, taxonomy, importance, natural-language boxes, Screener, overrides, "possibly missed", push | Quality/latency review (EN + TR); virtual boxes never mutate provider |
| P4 Product UX | Unified inbox, search, attachments, keyboard and gestures, snooze/schedule/follow-up, accessibility, settings, localization | Six-surface user journeys; capability matrix |
| P5 AI + agents | Context representations, AI Gateway/BYOK, credits, AI features, REST/MCP/webhooks, approval queue | AI eval, injection suite, scope/security review, credit integrity |
| P6 Hosting + commerce | Self-host compose, custom server address, billing, plan limits, trial, store packages, installers | Fresh self-host works with official apps; billing and store sandboxes |
| P7 Hardening + beta | Load/chaos/benchmarks, privacy deletion, penetration test, accessibility audit, staged beta | [E01–E20](../quality/acceptance-matrix.md) passed or explicitly approved exceptions; no critical vulnerability |
| P8 GA | Signed releases on all six surfaces, docs, status and incident runbooks, support, staged rollout | Store approvals, production monitoring, rollback ready |
| Post-MVP | Daily brief, calendar awareness, policy-bound auto-send, team UI, SSO/SCIM, Workspace organization onboarding, Team plan | Separate plans and gates |

<sub>Blueprint §19.2</sub>

## Blueprint phase → TODO.md phases

| TODO phase | Theme | Blueprint phase | Depends on |
|---|---|---|---|
| P0 | Project system (docs, ADRs, gates, repo) | — | — |
| P1 | Feasibility — client (G-01 shells, G-02 local store, G-03 HTML reader, G-04 composer) | P0 Feasibility | P0 |
| P2 | Feasibility — backend, model, push (G-05 provider engine, G-06 decision model, G-07 push) | P0 Feasibility | P0 |
| P3 | Feasibility — external gates (G-08 provider sign-in, G-09 stores/signing, G-10 license) + feasibility exit | P0 Feasibility | P1, P2 |
| P4 | Foundation — monorepo, toolchains, contracts, gate wiring, i18n and design-token scaffolding | P1 Foundation | P1, P2 |
| P5 | Foundation — backend core (domain, storage/migrations, tenancy+RLS, auth, vault, jobs/outbox/events, fake provider) | P1 Foundation | P4 |
| P6 | Foundation — client core (LocalStore, PlatformAdapter, sync engine, basic inbox/reader/compose, three shells) | P1 Foundation | P4, P5 |
| P7 | Providers — MIME pipeline + IMAP/SMTP adapter | P2 Providers | P5 |
| P8 | Providers — JMAP, presets, connection manager, initial/delta sync, drafts/send, multi-account | P2 Providers | P7 |
| P9 | Smart mail — decision engine (preprocessing, serving, taxonomy, calibration, versioned commit) | P3 Smart mail | P8, P2 |
| P10 | Smart mail — importance, overrides, natural-language boxes, Screener, possibly-missed, push | P3 Smart mail | P9, P6 |
| P11 | Product UX — unified inbox, reader, search, attachments, contacts | P4 Product UX | P6, P8 |
| P12 | Product UX — compose, keyboard/gestures, snooze/schedule/follow-up, settings, accessibility, localization, onboarding | P4 Product UX | P11, P10 |
| P13 | AI — context representations, AI Gateway/BYOK, AI features, injection defense | P5 AI + agents | P11 |
| P14 | Agents — REST surface, MCP server, webhooks, grants, approval queue, audit | P5 AI + agents | P13, P10 |
| P15 | Commerce — entitlements, credit ledger, billing, plan limits, trial | P6 Hosting + commerce | P5, P13 |
| P16 | Self-hosting + distribution — compose bundle, custom server address, push relay, installers, store packages | P6 Hosting + commerce | P12, P14 |
| P17 | Hardening + beta — load/chaos/benchmarks, privacy deletion, security, accessibility audit, E01–E20 | P7 Hardening + beta | P15, P16 |
| P18 | GA — signed releases, docs, status/runbooks, staged rollout | P8 GA | P17 |
| P19 | Post-MVP — daily brief, calendar awareness, auto-send, team UI, SSO/SCIM, Workspace onboarding, Team plan | Post-MVP | P18 |
| P20 | Live MVP — trust: session, send, sync, Gmail semantics, credential renewal | — (owner-approved round, 2026-12-24) | — |
| P21 | Live MVP — wiring: every built capability in the shipped app | — | P20 |
| P22 | Live MVP — design, direction B | — | P21 |
| P23 | Live MVP — acceptance on a real Gmail account | — | P22 |
| P24 | Folders — shared Archive, Spam and Trash, merged provider folders, new sidebar | — (owner-approved round, 2026-12-29) | P21 |
| P25 | Folders — folders and filters of the user, membership on the client | — | P24 |
| P26 | Folders — Primary, pinned strip, moving once or for good | — | P25 |
| P27 | Folders — extras, Newsletter field, Gmail tabs | — | P26 |

Task-level detail, status and exit checks live in [`TODO.md`](../../TODO.md); the project-system choice to use
finer phases is recorded in [ADR-0016](../adr/0016-project-system.md).

## First ADRs

| Blueprint ID | ADR file | Scope (blueprint) |
|---|---|---|
| `ADR-001` | [0001-single-client-codebase.md](../adr/0001-single-client-codebase.md) | Single client codebase: React/TypeScript, Electron and Capacitor shells, adapter interfaces, mobile performance evidence. |
| `ADR-002` | [0002-local-store.md](../adr/0002-local-store.md) | Local store: SQLite WASM/OPFS, FTS tokenizer, encryption and key lifecycle per surface. |
| `ADR-003` | [0003-html-reader-sandbox.md](../adr/0003-html-reader-sandbox.md) | HTML reader sandbox, two-pass sanitization and image proxy. |
| `ADR-004` | [0004-composer-library.md](../adr/0004-composer-library.md) | Composer library. |
| `ADR-005` | [0005-server-side-sync-and-credential-vault.md](../adr/0005-server-side-sync-and-credential-vault.md) | Server-side sync ownership, no-body-persistence proof, credential vault. |
| `ADR-006` | [0006-canonical-ids-threading-sync-protocol.md](../adr/0006-canonical-ids-threading-sync-protocol.md) | Canonical message IDs, threading, draft and sync protocol. |
| `ADR-007` | [0007-postgres-jobs-outbox-leasing.md](../adr/0007-postgres-jobs-outbox-leasing.md) | PostgreSQL jobs/outbox and at-least-once consistency; connection-manager leasing. |
| `ADR-008` | [0008-decision-model.md](../adr/0008-decision-model.md) | Decision model selection, benchmark corpus, licenses, serving runtime. |
| `ADR-009` | [0009-provider-presets-and-auth.md](../adr/0009-provider-presets-and-auth.md) | Provider presets and authentication methods (Gmail app password, Microsoft XOAUTH2, organization-owned OAuth client). |
| `ADR-010` | [0010-tenancy-roles-policy-audit.md](../adr/0010-tenancy-roles-policy-audit.md) | Tenancy, roles, grants, policy engine, audit. |
| `ADR-011` | [0011-api-contracts-scopes-approvals.md](../adr/0011-api-contracts-scopes-approvals.md) | API contracts, scopes, event schemas, approval and automation safety. |
| `ADR-012` | [0012-billing-credits-entitlements.md](../adr/0012-billing-credits-entitlements.md) | Billing, credits and plan entitlements. |
| `ADR-013` | [0013-self-hosted-push-relay-custom-server.md](../adr/0013-self-hosted-push-relay-custom-server.md) | Self-hosted push relay and custom-server behavior per surface. |
| `ADR-014` | [0014-license-cla-dependency-policy.md](../adr/0014-license-cla-dependency-policy.md) | Project license text, CLA, dependency policy. |
| `ADR-015` | [0015-retention-deletion-backup-region.md](../adr/0015-retention-deletion-backup-region.md) | Metadata retention, deletion, backup and data region. |

Setup ADRs added on 2026-12-03 (not in the blueprint):

| ADR file | Subject |
|---|---|
| [0016-project-system.md](../adr/0016-project-system.md) | Project system: layered verification, phase workflow, root budget, docs layout |
| [0017-brand-towhom-and-public-repository.md](../adr/0017-brand-towhom-and-public-repository.md) | Brand "ToWhom" and public repository from day one |
| [0018-ci-self-hosted-manual-local-merge-gate.md](../adr/0018-ci-self-hosted-manual-local-merge-gate.md) | CI: self-hosted, manual dispatch; local K2 is the merge gate |
| [0019-virtual-boxes-never-mutate-provider.md](../adr/0019-virtual-boxes-never-mutate-provider.md) | Virtual boxes never mutate provider state |

ADR statuses: [ADR index](../adr/README.md).

<sub>Blueprint §19.3</sub>
