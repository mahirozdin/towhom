# Risk register

> Last updated: 2026-12-03 — P0.09
> Source: blueprint §20.3 · Owner of: known project risks, their type ([RISK-ACCEPTED] or severity) and their handling

[RISK-ACCEPTED] risks are tracked here and are not release gates ([tag legend](decisions.md#tag-legend)).

## Risks

| Risk | Type | Handling |
|---|---|---|
| Provider terms, data-protection law and AI-vendor terms are not externally reviewed (D-12) | **[RISK-ACCEPTED]** | Owner responsibility; conservative technical defaults (minimization, transient processing, consent) |
| Gmail depends on app passwords, which Google labels "not recommended", needs 2-Step Verification and can be blocked by Workspace admins or withdrawn | **[RISK-ACCEPTED]** | Guided flow; organization-owned OAuth client for Workspace; optional verified-client track available |
| No Microsoft Graph: tenants with IMAP or SMTP AUTH disabled cannot be fully served | **[RISK-ACCEPTED]** | Honest capability errors and admin guidance |
| Backend stores full-mailbox credentials for every user | High | Vault design ([credential vault](../security/threat-model.md#credential-vault)), penetration test, least privilege, self-hosting option |
| One web codebase must feel native on phones | High | Gates G-01, G-02; performance budgets as release blockers |
| XSS in the shared client would affect every surface | High | CSP, sandboxed reader, Electron hardening, security tests |
| IMAP sync correctness across providers and scale of long-lived connections | High | Stalwart in CI, live contract suites, chaos tests, connection-manager leasing |
| Zero-shot decision-model quality, especially Turkish and the importance task | High | Gate G-06, fine-tune path, needs-review fallback, "possibly missed" view |
| Important false negatives damage trust | High | Conservative thresholds, explanations, overrides, safety-net view |
| Free-tier cost (connections + inference for every mailbox) | Medium | Capacity model, measured go/no-go, mailbox-based entitlements |
| Source-available license reduces community adoption and blocks GPL-family dependencies — *superseded by [ADR-0014](../adr/0014-license-cla-dependency-policy.md) (AGPL-3.0-only): third parties may host ToWhom commercially under AGPL obligations; GPL-family dependencies stay excluded by policy* | Medium | Clear terminology, permissive-only dependency policy, CLA |
| Store rejection of web-view-based mobile apps | Medium | Gate G-09; real native capabilities via plugins |
| Prompt injection through email content | High | [Prompt-injection defense](../architecture/ai-gateway.md#prompt-injection-defense--design) controls; draft-only MVP; approvals |
| Simultaneous six-surface launch multiplies QA and release work | Medium | One codebase, one test suite on all surfaces, CI matrix from the first commit |

Competitor stacks and model-card numbers are reference points, not proof of this implementation. No
independent benchmark has been executed for this document.

Note: "Stalwart in CI" and "CI matrix from the first commit" are carried out under
[ADR-0018](../adr/0018-ci-self-hosted-manual-local-merge-gate.md) (local K2 merge gate plus manually dispatched
self-hosted CI; no mobile/Apple builds in CI); see [testing strategy](../quality/testing.md#where-these-run).

<sub>Blueprint §20.3</sub>
