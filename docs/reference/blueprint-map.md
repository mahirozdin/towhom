# Blueprint traceability matrix

> Last updated: 2026-12-29 — P24.00, P0.02
> Source: frozen blueprint v2.0 ([docs/blueprint/email-client-blueprint-v2.0.md](../blueprint/email-client-blueprint-v2.0.md)) · Owner of: where every blueprint section lives in the living docs

Every numbered section of the frozen blueprint maps to at least one living document. `npm run docs:check`
(check D2) derives the required section list from the blueprint's headings and fails if a row is missing,
a target does not exist, or the last cell is not `yes`. **Loss = 0** is a gate, not a claim.

How to read it: the first target is the document that *owns* the section's content; further targets hold a
decision record (ADR) or the part of the section that belongs to another topic. When a living document and
the blueprint disagree, the living document plus its ADR win (the blueprint is frozen history; see
[docs/blueprint/README.md](../blueprint/README.md)).

| Section | Blueprint title | Living document(s) | Complete |
|---|---|---|---|
| §0.1 | Tags | [decisions.md](decisions.md) | yes |
| §0.2 | Rules | [product/vision-and-scope.md](../product/vision-and-scope.md) · [development/conventions.md](../development/conventions.md) | yes |
| §0.3 | What changed from v1.0 | [decisions.md](decisions.md) | yes |
| §1.1 | Product thesis | [product/vision-and-scope.md](../product/vision-and-scope.md) | yes |
| §1.2 | Target users | [product/vision-and-scope.md](../product/vision-and-scope.md) | yes |
| §1.3 | MVP scope — [DECISION] | [product/vision-and-scope.md](../product/vision-and-scope.md) | yes |
| §1.4 | Post-MVP roadmap (not MVP commitments) | [product/vision-and-scope.md](../product/vision-and-scope.md) | yes |
| §1.5 | Out of scope — [DECISION] | [product/vision-and-scope.md](../product/vision-and-scope.md) | yes |
| §1.6 | Success metrics — [TARGET] | [product/vision-and-scope.md](../product/vision-and-scope.md) | yes |
| §2.1 | Plans | [product/commercial-model.md](../product/commercial-model.md) | yes |
| §2.2 | Billing contract — [DESIGN] | [product/commercial-model.md](../product/commercial-model.md) · [adr/0012-billing-credits-entitlements.md](../adr/0012-billing-credits-entitlements.md) | yes |
| §3.1 | Design system — [DECISION] premium, minimal, keyboard-first | [product/ux.md](../product/ux.md) | yes |
| §3.2 | Onboarding flow | [product/ux.md](../product/ux.md) | yes |
| §3.3 | Screens and acceptance criteria | [product/ux.md](../product/ux.md) | yes |
| §3.4 | Workflows | [product/ux.md](../product/ux.md) | yes |
| §4.1 | Physical mailbox ≠ virtual box — [DECISION] | [product/smart-boxes.md](../product/smart-boxes.md) · [adr/0019-virtual-boxes-never-mutate-provider.md](../adr/0019-virtual-boxes-never-mutate-provider.md) | yes |
| §4.2 | Taxonomy (answered by the decision model, §10) | [product/smart-boxes.md](../product/smart-boxes.md) | yes |
| §4.3 | Importance policy — [DESIGN] | [product/smart-boxes.md](../product/smart-boxes.md) | yes |
| §4.4 | Custom smart boxes — [DECISION] natural language, free, no LLM | [product/smart-boxes.md](../product/smart-boxes.md) | yes |
| §5.1 | Core model — [DECISION] | [architecture/overview.md](../architecture/overview.md) · [adr/0005-server-side-sync-and-credential-vault.md](../adr/0005-server-side-sync-and-credential-vault.md) | yes |
| §5.2 | Why server-side sync (recorded trade-off) | [architecture/overview.md](../architecture/overview.md) | yes |
| §5.3 | Architecture diagram | [architecture/overview.md](../architecture/overview.md) | yes |
| §5.4 | Technology selection | [architecture/overview.md](../architecture/overview.md) | yes |
| §5.5 | Backend module boundaries | [architecture/overview.md](../architecture/overview.md) | yes |
| §5.6 | Deployment topology | [architecture/overview.md](../architecture/overview.md) | yes |
| §6.1 | Principle — [DECISION] | [architecture/client.md](../architecture/client.md) · [adr/0001-single-client-codebase.md](../adr/0001-single-client-codebase.md) | yes |
| §6.2 | Surface matrix | [architecture/client.md](../architecture/client.md) | yes |
| §6.3 | Client rules — [DESIGN] | [architecture/client.md](../architecture/client.md) | yes |
| §6.4 | Local storage and offline | [architecture/client.md](../architecture/client.md) · [adr/0002-local-store.md](../adr/0002-local-store.md) | yes |
| §6.5 | HTML mail rendering — [DESIGN, GATE] | [architecture/client.md](../architecture/client.md) · [adr/0003-html-reader-sandbox.md](../adr/0003-html-reader-sandbox.md) | yes |
| §6.6 | Notifications | [architecture/client.md](../architecture/client.md) | yes |
| §7.1 | Canonical contract | [architecture/providers.md](../architecture/providers.md) | yes |
| §7.2 | Provider presets — [DECISION] only IMAP/SMTP and JMAP | [architecture/providers.md](../architecture/providers.md) · [adr/0009-provider-presets-and-auth.md](../adr/0009-provider-presets-and-auth.md) | yes |
| §7.3 | Authentication reality — [GATE] per preset | [architecture/providers.md](../architecture/providers.md) | yes |
| §7.4 | Google Workspace as first enterprise target — [DECISION] post-MVP path | [architecture/providers.md](../architecture/providers.md) | yes |
| §7.5 | IMAP + SMTP adapter | [architecture/providers.md](../architecture/providers.md) | yes |
| §7.6 | JMAP adapter | [architecture/providers.md](../architecture/providers.md) | yes |
| §8.1 | Two sync planes | [architecture/sync.md](../architecture/sync.md) | yes |
| §8.2 | Initial sync | [architecture/sync.md](../architecture/sync.md) | yes |
| §8.3 | Real-time, reconciliation and idempotency | [architecture/sync.md](../architecture/sync.md) | yes |
| §8.4 | Offline commands, optimistic state, conflicts | [architecture/sync.md](../architecture/sync.md) | yes |
| §8.5 | Sending, scheduled send, snooze | [architecture/sync.md](../architecture/sync.md) | yes |
| §8.6 | Cache, search, threading, attachments | [architecture/sync.md](../architecture/sync.md) | yes |
| §9.1 | Data ownership and retention matrix — [DECISION] | [architecture/data-model.md](../architecture/data-model.md) | yes |
| §9.2 | Retention defaults — [PROPOSED], configuration-driven | [architecture/data-model.md](../architecture/data-model.md) | yes |
| §9.3 | Tenancy model — enterprise-ready from the first migration — [DECISION] | [architecture/data-model.md](../architecture/data-model.md) · [adr/0010-tenancy-roles-policy-audit.md](../adr/0010-tenancy-roles-policy-audit.md) | yes |
| §9.4 | PostgreSQL logical schema (migration draft) | [architecture/data-model.md](../architecture/data-model.md) | yes |
| §9.5 | Client SQLite schema | [architecture/data-model.md](../architecture/data-model.md) | yes |
| §10.1 | Decisions — [DECISION] | [architecture/decision-engine.md](../architecture/decision-engine.md) · [adr/0008-decision-model.md](../adr/0008-decision-model.md) | yes |
| §10.2 | Candidate models (not yet selected) — [GATE: P0 bake-off] | [architecture/decision-engine.md](../architecture/decision-engine.md) | yes |
| §10.3 | Pipeline | [architecture/decision-engine.md](../architecture/decision-engine.md) | yes |
| §10.4 | Personalization without rules | [architecture/decision-engine.md](../architecture/decision-engine.md) | yes |
| §10.5 | User overrides | [architecture/decision-engine.md](../architecture/decision-engine.md) | yes |
| §10.6 | Training and evaluation plan | [architecture/decision-engine.md](../architecture/decision-engine.md) | yes |
| §11.1 | Managed AI and BYOK — [DECISION] | [architecture/ai-gateway.md](../architecture/ai-gateway.md) | yes |
| §11.2 | AI features | [architecture/ai-gateway.md](../architecture/ai-gateway.md) | yes |
| §11.3 | Token-optimized representations | [architecture/ai-gateway.md](../architecture/ai-gateway.md) | yes |
| §11.4 | Request lifecycle and credits | [architecture/ai-gateway.md](../architecture/ai-gateway.md) | yes |
| §11.5 | Prompt-injection defense — [DESIGN] | [architecture/ai-gateway.md](../architecture/ai-gateway.md) | yes |
| §12.1 | Decisions | [architecture/automation.md](../architecture/automation.md) | yes |
| §12.2 | Policy shape and execution order (post-MVP auto-send) | [architecture/automation.md](../architecture/automation.md) | yes |
| §12.3 | Guardrails | [architecture/automation.md](../architecture/automation.md) | yes |
| §13.1 | Decisions — [DECISION] | [api/rest.md](../api/rest.md) · [adr/0011-api-contracts-scopes-approvals.md](../adr/0011-api-contracts-scopes-approvals.md) | yes |
| §13.2 | API conventions — [DESIGN] | [api/rest.md](../api/rest.md) | yes |
| §13.3 | MCP server | [api/mcp.md](../api/mcp.md) | yes |
| §13.4 | Webhook events | [api/webhooks.md](../api/webhooks.md) | yes |
| §14.1 | Threat model | [security/threat-model.md](../security/threat-model.md) | yes |
| §14.2 | Credential vault — [DESIGN] | [security/threat-model.md](../security/threat-model.md) | yes |
| §14.3 | Auth and access | [security/threat-model.md](../security/threat-model.md) | yes |
| §14.4 | Provider and platform compliance | [security/privacy-compliance.md](../security/privacy-compliance.md) | yes |
| §14.5 | Privacy and lifecycle | [security/privacy-compliance.md](../security/privacy-compliance.md) | yes |
| §15.1 | License — [DECISION] | [self-hosting/licensing.md](../self-hosting/licensing.md) · [adr/0014-license-cla-dependency-policy.md](../adr/0014-license-cla-dependency-policy.md) | yes |
| §15.2 | Deployment bundle | [self-hosting/deployment.md](../self-hosting/deployment.md) | yes |
| §15.3 | Official apps with a custom server address — [DECISION] | [self-hosting/deployment.md](../self-hosting/deployment.md) · [adr/0013-self-hosted-push-relay-custom-server.md](../adr/0013-self-hosted-push-relay-custom-server.md) | yes |
| §15.4 | Distribution | [self-hosting/distribution.md](../self-hosting/distribution.md) | yes |
| §16.1 | Performance budget — [TARGET], all unmeasured | [benchmarks/performance-budget.md](../benchmarks/performance-budget.md) | yes |
| §16.2 | Capacity model | [benchmarks/capacity-and-cost.md](../benchmarks/capacity-and-cost.md) | yes |
| §16.3 | Economics and instrumentation | [benchmarks/capacity-and-cost.md](../benchmarks/capacity-and-cost.md) | yes |
| §17.1 | Test pyramid and fixtures | [quality/testing.md](../quality/testing.md) · [development/verification.md](../development/verification.md) | yes |
| §17.2 | End-to-end acceptance matrix | [quality/acceptance-matrix.md](../quality/acceptance-matrix.md) | yes |
| §18.1 | Monorepo — [DESIGN] | [development/conventions.md](../development/conventions.md) · [adr/0016-project-system.md](../adr/0016-project-system.md) | yes |
| §18.2 | Workflow | [development/conventions.md](../development/conventions.md) · [adr/0018-ci-self-hosted-manual-local-merge-gate.md](../adr/0018-ci-self-hosted-manual-local-merge-gate.md) · [development/workflow.md](../development/workflow.md) | yes |
| §18.3 | Observability and operations | [operations/observability.md](../operations/observability.md) | yes |
| §18.4 | Definition of Done | [development/conventions.md](../development/conventions.md) · [AGENTS.md](../../AGENTS.md) | yes |
| §19.1 | P0 feasibility gates | [implementation-plan.md](implementation-plan.md) · [TODO.md](../../TODO.md) | yes |
| §19.2 | Phases | [implementation-plan.md](implementation-plan.md) · [TODO.md](../../TODO.md) | yes |
| §19.3 | First ADRs | [implementation-plan.md](implementation-plan.md) · [adr/README.md](../adr/README.md) | yes |
| §20.1 | Owner decisions (confirmed 1 December 2026) | [decisions.md](decisions.md) | yes |
| §20.2 | Items awaiting owner confirmation or measurement | [open-items.md](open-items.md) · [TODO.md](../../TODO.md) | yes |
| §20.3 | Risk register | [risks.md](risks.md) | yes |
| §21 | References | [references.md](references.md) | yes |

## Parts of the blueprint without a section number

| Part | Living document |
|---|---|
| Header block (version, decision date, status, brand, purpose) | [product/vision-and-scope.md](../product/vision-and-scope.md) · [adr/0017](../adr/0017-brand-towhom-and-public-repository.md) |
| Table of contents | [docs/README.md](../README.md) |
| Final product principle | [product/vision-and-scope.md](../product/vision-and-scope.md) |

## Identifier families

| IDs | Defined in |
|---|---|
| `D-01…D-25` owner decisions | [decisions.md](decisions.md) |
| `G-01…G-10` feasibility gates | [implementation-plan.md](implementation-plan.md) |
| `UX-01…UX-16` screens | [product/ux.md](../product/ux.md) |
| `E01…E20` acceptance scenarios | [quality/acceptance-matrix.md](../quality/acceptance-matrix.md) |
| `R1…R20` references | [references.md](references.md) |
| `I-01…I-18` invariants | [AGENTS.md](../../AGENTS.md) |
| `ADR-0001…` decisions records | [adr/README.md](../adr/README.md) |
| `P0…P27` phases, `M..` manual tasks, `MV-..` manual verification | [TODO.md](../../TODO.md) |
