# Documentation map

> Last updated: 2026-12-31 — P26.12, P24.00, P23.05, P20.27, P20.00, P17.12, P17.07, P17.06
> Source: project system ([ADR-0016](adr/0016-project-system.md)) · Owner of: the "if you are asking X, look at Y" map of every project document and the source-priority order

One topic lives in one file. Find your question below, open that file, and follow its links. Agents start
from the task slice (`npm run next`) and open only what the slice points to.

## Root files

| If you are asking… | Look at |
|---|---|
| What is ToWhom, what is its status, how do I find my way in? | [README.md](../README.md) |
| What are the binding rules for agents: invariants, critical paths, commands, Definition of Done? | [AGENTS.md](../AGENTS.md) (Claude entry point: [CLAUDE.md](../CLAUDE.md)) |
| What are the MUST / MUST NOT rules, trust and module boundaries, and the ADR index? | [ARCHITECTURE.md](../ARCHITECTURE.md) |
| What is the next task, which phases exist, what is manual or waiting for a device check? | [TODO.md](../TODO.md) |
| What was done, when, and with which verification result? | [RUNLOG.md](../RUNLOG.md) |
| How do I report a vulnerability, and which security rules are binding? | [SECURITY.md](../SECURITY.md) |
| Can I contribute, and under which rules? | [CONTRIBUTING.md](../CONTRIBUTING.md) |
| Which rules apply when I touch credentials, tenancy, sync, MIME, the decision engine, AI/agents, billing, shells or contracts? | `.claude/rules/*.md` (listed in the critical-path table of [AGENTS.md](../AGENTS.md)) |

## Product

| If you are asking… | Look at |
|---|---|
| What is the positioning, who are the users, what is in and out of MVP, what is post-MVP, what is removed from the product? | [product/vision-and-scope.md](product/vision-and-scope.md) |
| Which plans exist, what do they include, how do entitlements, credits and billing events work? | [product/commercial-model.md](product/commercial-model.md) |
| What is the design system, the onboarding flow, the screen list (UX-01…UX-16) and their acceptance criteria? | [product/ux.md](product/ux.md) |
| Which capabilities (push, notifications, file dialogs, key storage…) does each surface offer, and where do surfaces differ? | [product/capability-matrix.md](product/capability-matrix.md) |
| What is a virtual box, the taxonomy, the importance policy, a natural-language custom box? | [product/smart-boxes.md](product/smart-boxes.md) |
| What is a folder of the user, how does its filter read, what is Primary, what happens to a message that is moved, and which texts say so (EN + TR)? | [product/folders.md](product/folders.md) |
| How do other mail products handle filters, split inboxes and moves, and why do the folder ideas have their order? | [research/folders-2026-12-29.md](research/folders-2026-12-29.md) |

## Architecture

| If you are asking… | Look at |
|---|---|
| How do provider, backend and client fit together; which technology and module boundaries; how is it deployed? | [architecture/overview.md](architecture/overview.md) |
| How does one TypeScript/React codebase run on six surfaces; local store, offline, HTML rendering, notifications? | [architecture/client.md](architecture/client.md) |
| What does the `ProviderAdapter` contract look like; which presets and auth methods; IMAP/SMTP and JMAP rules? | [architecture/providers.md](architecture/providers.md) |
| How do sync planes, cursors, offline actions, conflicts, sending, scheduled send, snooze, search and threading work? | [architecture/sync.md](architecture/sync.md) |
| Which data is stored where, for how long; tenancy model; PostgreSQL and client SQLite schemas? | [architecture/data-model.md](architecture/data-model.md) |
| How does classification work: model candidates, pipeline, task set, overrides, training and evaluation? | [architecture/decision-engine.md](architecture/decision-engine.md) |
| How do managed AI and BYOK, AI features, context representations, credits and prompt-injection defense work? | [architecture/ai-gateway.md](architecture/ai-gateway.md) |
| What may automation do, what is the policy shape, which guardrails apply? | [architecture/automation.md](architecture/automation.md) |

## API

| If you are asking… | Look at |
|---|---|
| What are the REST conventions, endpoints, scopes, status codes and error shape? | [api/rest.md](api/rest.md) |
| Which MCP tools exist, how are they authorized and what needs approval? | [api/mcp.md](api/mcp.md) |
| Which webhook events exist; how are they signed, delivered, replayed and SSRF-guarded? | [api/webhooks.md](api/webhooks.md) |

## Security

| If you are asking… | Look at |
|---|---|
| Which threats and controls exist; how does the credential vault work; how do auth and access work? | [security/threat-model.md](security/threat-model.md) |
| What did the separate security reviews of phase P20 (session, sealed record, sending, mailbox password) find, and what is still open? | [security/review-p20.md](security/review-p20.md) · [trial address](security/review-trial.md) |
| What do we claim about privacy, consent, encryption (not E2EE) and provider/store compliance? | [security/privacy-compliance.md](security/privacy-compliance.md) |

## Self-hosting

| If you are asking… | Look at |
|---|---|
| What is the license (AGPL-3.0-only), what may others do with ToWhom, what is the contributor agreement status and the dependency license policy? | [self-hosting/licensing.md](self-hosting/licensing.md) |
| How is the backend deployed with Compose; how does a custom server address work; how does self-hosted push work? | [self-hosting/deployment.md](self-hosting/deployment.md) |
| How is each surface packaged, signed and released? | [self-hosting/distribution.md](self-hosting/distribution.md) |
| How do I build, sign and verify my own ToWhom release? | [self-hosting/own-build.md](self-hosting/own-build.md) |

## Benchmarks, quality, operations

| If you are asking… | Look at |
|---|---|
| Which performance targets exist and how are they measured? (Targets only — nothing is measured yet.) | [benchmarks/performance-budget.md](benchmarks/performance-budget.md) |
| How much does the context builder's `relevant_text` save against `clean_text`, on which corpus, and with what information loss (P13.01)? | [benchmarks/context-reduction.md](benchmarks/context-reduction.md) |
| How fast are the 100k-message list, open, search and scroll frame on Chromium, Firefox, WebKit and Electron, and which regression gate guards them (P11.10)? | [benchmarks/client-perf.md](benchmarks/client-perf.md) |
| How long do the web cold load and the web/desktop warm start take, and how much memory does the Electron process tree hold idle and with a thread + composer (P17.12)? | [benchmarks/startup-memory.md](benchmarks/startup-memory.md) |
| Does one client build run in browser, Electron and Capacitor Android (G-01)? | [benchmarks/g01-shell-spike.md](benchmarks/g01-shell-spike.md) |
| Does a 100k-row list meet the mobile scroll and warm-start budgets in Android WebView (G-01)? | [benchmarks/g01-mobile-scroll-startup.md](benchmarks/g01-mobile-scroll-startup.md) |
| How do I run G-01/G-02 on iOS and macOS (Mac mini, MV-01), and what did the simulator/macOS runs show? | [benchmarks/g01-apple-run-kit.md](benchmarks/g01-apple-run-kit.md) |
| Does SQLite WASM + FTS5 on OPFS persist and stay fast with 100k rows in Chromium, Firefox, WebKit, Electron and Android WebView (G-02)? Which tokenizer handles Turkish and CJK, and how are rows and the FTS index encrypted? | [benchmarks/g02-local-store.md](benchmarks/g02-local-store.md) |
| Does untrusted mail HTML stay inert and render the same in the sandboxed reader (DOMPurify + iframe + CSP) on every engine — golden corpus, escape probes, fuzz (G-03)? | [benchmarks/g03-reader.md](benchmarks/g03-reader.md) |
| Which composer editor (TipTap or Lexical) handles paste hygiene, IME, RTL, `cid:` images and typing with a huge quoted thread within budget (G-04)? | [benchmarks/g04-composer.md](benchmarks/g04-composer.md) |
| Are the Rust IMAP/SMTP/MIME/JMAP crates license-clean and maintained, and how do UIDVALIDITY, QRESYNC, IDLE, MOVE, APPEND and a lost SMTP `DATA` reply behave on Stalwart (G-05)? | [benchmarks/g05-provider-engine.md](benchmarks/g05-provider-engine.md) |
| What does the G-06 synthetic EN+TR benchmark corpus contain, how is it split and locked, and which §10.6 metrics does the evaluator compute; how do the candidates score zero-shot and how fast do they serve (ONNX Runtime vs `gliner2` sidecar) (G-06)? | [benchmarks/g06-decision-model.md](benchmarks/g06-decision-model.md) |
| Can the Rust backend send an encrypted opaque Web Push wake-up to Chromium (FCM) and Firefox (autopush) with its own VAPID key; what do the push services answer (G-07)? | [benchmarks/g07-push.md](benchmarks/g07-push.md) |
| Which store policies apply to the packaged apps, and how are the five targets packaged and signed locally (unsigned mode, never CI) (G-09)? | [benchmarks/g09-store-signing.md](benchmarks/g09-store-signing.md) |
| How does the guided Gmail app-password flow handle 2-Step Verification, Advanced Protection and a Workspace admin block, and how is its usability tested with a real person (G-08, MV-02)? | [benchmarks/g08-gmail-app-password.md](benchmarks/g08-gmail-app-password.md) |
| What do the backend load and chaos suites assert, and what did the metadata API, live sessions, serving runtime, API crash and database outage measure (P17.01)? | [benchmarks/load-and-chaos.md](benchmarks/load-and-chaos.md) |
| How do capacity and free-tier cost scale; what is the economics model? | [benchmarks/capacity-and-cost.md](benchmarks/capacity-and-cost.md) |
| Which kinds of tests exist (unit, property, fuzz, contract, chaos, e2e, security, AI eval)? | [quality/testing.md](quality/testing.md) |
| Which end-to-end acceptance scenarios (E01…E20) exist and what is each pass condition? | [quality/acceptance-matrix.md](quality/acceptance-matrix.md) |
| What does the accessibility audit cover (full axe, keyboard-only, modal focus trap), what did it fix, and which screen-reader scripts does the VoiceOver/TalkBack/NVDA pass (MV-04) follow? | [quality/accessibility-audit.md](quality/accessibility-audit.md) |
| What worked and what failed in the live run against a real Gmail account, which Gmail behaviour is proven, and which privacy rules bind live runs? | [quality/live-gmail-2026-12-24.md](quality/live-gmail-2026-12-24.md) |
| Which steps of the live acceptance passed, on which surface and commit, and which findings are open? | [quality/live-acceptance.md](quality/live-acceptance.md) |
| What is observed, alerted and backed up; what never appears in observability? | [operations/observability.md](operations/observability.md) |
| What does an operator do when an alert fires? | [operations/runbooks.md](operations/runbooks.md) |

## Development

| If you are asking… | Look at |
|---|---|
| How do I set up a machine or start a new agent session; local resource and port rules? | [development/setup.md](development/setup.md) |
| Which `npm run` commands exist and what does each do? | [development/commands.md](development/commands.md) |
| How is work executed: `/isler`, `/faz`, the phase chain, review and fix loop? | [development/workflow.md](development/workflow.md) |
| Which verification layer (K1–K4) and which gate runs when? | [development/verification.md](development/verification.md) |
| I changed X — which documents must change in the same commit? | [development/doc-protocol.md](development/doc-protocol.md) |
| What exactly must a live MVP task (P20–P23) do: scope, first red tests, acceptance? | P20 [trust](development/live-mvp/p20-trust.md) · P21 [wiring](development/live-mvp/p21-wiring.md) · P22 [design](development/live-mvp/p22-design.md) and [what the walks of the screens found](development/live-mvp/p22-walk.md) ([second](development/live-mvp/p22-walk-2.md) and [third round](development/live-mvp/p22-walk-3.md)) · P23 [live acceptance](development/live-mvp/p23-live-acceptance.md) |
| What exactly must a folder task (P24–P27) do: scope, order, first red tests, measures and colours, acceptance? | P24 [shared boxes and sidebar](development/folders/p24-shared-boxes.md) · P25 [folders and filters](development/folders/p25-folders-and-filters.md) · P26 [Primary, strip, moving](development/folders/p26-primary-strip-drag.md) and [fixes of the walkthrough](development/folders/p26-walkthrough-fixes.md) · P27 [extras and Gmail tabs](development/folders/p27-extras-gmail-tabs.md) |
| What are the document rules, monorepo layout, engineering workflow and feature Definition of Done? | [development/conventions.md](development/conventions.md) |

## Reference and decisions

| If you are asking… | Look at |
|---|---|
| What do the tags mean; which owner decisions (D-01…D-25) exist; what changed from v1.0? | [reference/decisions.md](reference/decisions.md) |
| What is still undecided or unmeasured, and what is the default until then? | [reference/open-items.md](reference/open-items.md) |
| Which risks are tracked or accepted (`[RISK-ACCEPTED]`)? | [reference/risks.md](reference/risks.md) |
| Which external references (R1…R20) back the design? | [reference/references.md](reference/references.md) |
| What are the feasibility gates (G-01…G-10), blueprint phases, and how do they map to `TODO.md` phases? | [reference/implementation-plan.md](reference/implementation-plan.md) |
| Where did each blueprint section go? | [reference/blueprint-map.md](reference/blueprint-map.md) |
| Why was an architectural decision taken, and what deviates from the blueprint? | [adr/README.md](adr/README.md) |
| What did the original, frozen blueprint say? (Never edited — I-17.) | [blueprint/email-client-blueprint-v2.0.md](blueprint/email-client-blueprint-v2.0.md) |
| Where are older run-log rows and closed TODO phases? | `docs/run-log/` and `docs/todo/archive.md` (created by `doc_budget.py` when budgets are exceeded) |

## Source priority

When two sources disagree, the higher one wins:

1. The owner's explicit instruction
2. [SECURITY.md](../SECURITY.md)
3. ADRs ([adr/README.md](adr/README.md))
4. [TODO.md](../TODO.md)
5. [AGENTS.md](../AGENTS.md)
6. `docs/` (living documents)
7. The frozen blueprint ([blueprint/](blueprint/email-client-blueprint-v2.0.md))

Never resolve a conflict silently: record it as an ADR or a `TODO.md` task.
