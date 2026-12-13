# Open items

> Last updated: 2026-12-09 — P3.06
> Source: blueprint §20.2 · Owner of: items awaiting owner confirmation or measurement, their defaults until resolved, and where each is tracked

Gates G-xx are defined in the [implementation plan](implementation-plan.md#feasibility-gates). Manual owner
tasks are tracked in [`TODO.md`](../../TODO.md) under "Manuel işler".

## Items awaiting owner confirmation or measurement

| Item | Status | Default until resolved | Tracked by |
|---|---|---|---|
| Brand name, .com domain, trademark | Name decided: **ToWhom** ([ADR-0017](../adr/0017-brand-towhom-and-public-repository.md), 2026-12-03). Exact-match .com domain and trademark: [TBD] (blueprint status for the whole row: [TBD]) | Neutral codename (superseded for the name by ADR-0017); no domain purchase by anyone but the owner | TODO.md — Manuel işler |
| Plan entitlements (Free 2 mailboxes, 3 custom boxes; Pro unlimited with soft cap; annual −20%; 7-day AI trial) | [PROPOSED] | As in [plans](../product/commercial-model.md#plans), config-driven (built P15.01: `entitlements.proposed.json`, reported `provisional`) | TODO.md — Manuel işler |
| Exact prices, store price tiers, payment vendor | [TBD] | ~12 / ~25 USD; verify competitor pricing on official pages | TODO.md — Manuel işler |
| Exact license text (blueprint: Sustainable Use class vs PolyForm Shield) | Resolved 2026-12-03: AGPL-3.0-only ([ADR-0014](../adr/0014-license-cla-dependency-policy.md)) | — (repository public under AGPL-3.0-only, [ADR-0017](../adr/0017-brand-towhom-and-public-repository.md)) | G-10 (license part closed) |
| Contributor agreement under AGPL-3.0-only (CLA / DCO / none) and its wording | [TBD], gate G-10 remainder; options and recommendation (CLA as licence grant, fallback DCO) in [ADR-0014](../adr/0014-license-cla-dependency-policy.md#contributor-agreement-options-g-10-p306) | No external contribution merged | TODO.md M04 |
| Mobile shell = Capacitor | [DESIGN], gate G-01/G-09 | Capacitor | G-01, G-09 |
| Local store on mobile web views | Gate G-02 | WASM first, native SQLite plugin fallback | G-02 |
| Decision model choice, thresholds, launch language list | Gate G-06 | Candidate bake-off; conservative needs-review fallback | G-06 |
| Offline cache defaults (30 days web/mobile, 90 days desktop) | [PROPOSED] | User-changeable | TODO.md — Manuel işler |
| Official cloud region (single EU region) | [PROPOSED] | EU | TODO.md — Manuel işler |
| Managed AI credits, rate limits, fair use | [TBD] | Configurable; no invented entitlement | TODO.md — Manuel işler |
| Retention numbers, deletion SLA | [PROPOSED] | [Retention defaults](../architecture/data-model.md#retention-defaults) | TODO.md — Manuel işler |
| Optional verified Google OAuth client ("Sign in with Google") | Not planned; owner decision | App password only | TODO.md — Manuel işler |
| Microsoft publisher verification for work/school tenants | [TBD] | Personal accounts first; admin-consent guidance | TODO.md — Manuel işler |
| Team plan price and packaging | [TBD], post-MVP | — | TODO.md — Manuel işler |
| Self-hosted mobile push relay | Gate G-07 | Capability flag; degraded mode documented | G-07 |
| SLA, support model, infra topology and budget | [TBD] | Measure in pilot; no unverified SLA | TODO.md — Manuel işler |

<sub>Blueprint §20.2</sub>
