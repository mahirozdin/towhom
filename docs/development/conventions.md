# Engineering conventions

> Last updated: 2026-12-29 — P25.01, P24.00, P22.21
> Source: blueprint §0.2 (document/ADR/language/quoting rules), §18.1, §18.2, §18.4 · Owner of: document rules, monorepo layout, engineering workflow and the feature Definition of Done

## Document rules

- Blueprint v2.0 replaces v1.0 entirely. Where v1.0 and v2.0 disagree, v2.0 wins. The frozen blueprint lives
  in [`docs/blueprint/`](../blueprint/email-client-blueprint-v2.0.md) and is never edited (I-17,
  [ADR-0016](../adr/0016-project-system.md)).
- Endpoints, types and schemas in the blueprint and the living docs are implementation contract drafts, not
  tested code.
- Architectural deviations are recorded as ADRs (Architecture Decision Records) under [`docs/adr/`](../adr/).
  Owner decisions are never changed silently.
- No benchmark, price of a third party, or provider policy stated in the blueprint or the living docs may be
  quoted externally without re-verification at implementation time.
- Documentation is written in English. All code, identifiers, schema names and commit messages are English.
  User-facing strings are localized (English and Turkish from day one, I-14): add each key to both
  `apps/client/src/i18n/locales/en.json` and `tr.json` and read it through `useT()`. A text that counts
  takes `{count}` and has a second key `<key>One` for exactly one, which `translate` picks (P22.21).
- Tag meanings (`[DECISION]`, `[DESIGN]`, `[PROPOSED]`, `[TARGET]`, `[GATE]`, `[TBD]`, `[RISK-ACCEPTED]`):
  [tag legend](../reference/decisions.md#tag-legend).
- Items removed from the product and never to be reintroduced without an owner decision:
  [removed from the product](../product/vision-and-scope.md#removed-from-the-product).

<sub>Blueprint §0.2</sub>

## Monorepo layout

[DESIGN]

```text
towhom/
  README.md
  LICENSE  NOTICE  CLA.md          # LICENSE = AGPL-3.0-only text; CLA.md only if the owner picks a CLA (M04)
  docs/
    adr/  architecture/  security/  api/  self-hosting/  benchmarks/  research/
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
      service/ egress/
    bin/{api,worker}/
    migrations/
  models/
    registry/ evaluator/ training/ exports/     # license recorded per artifact
  contracts/
    openapi.yaml  event-schemas/  mcp/  box-schema/  policy-schema/
    folder-schema/          # filter of a user's folder; its examples/ run on both sides (ADR-0037)
  infra/
    compose/ images/ deployment/ observability/
  tests/
    fixtures/ provider-contracts/ e2e/ security/ load/ chaos/ html-corpus/ injection-suite/
  tools/
  .github/workflows/
```

Deviation ([ADR-0016](../adr/0016-project-system.md)): the blueprint placed itself at `docs/BLUEPRINT.md`;
ToWhom keeps the frozen blueprint in `docs/blueprint/` and splits it into living docs under `docs/` (index:
[`docs/README.md`](../README.md)). Project scripts live in `infra/scripts/`.

Rules:

- `contracts/openapi.yaml` is the source of truth; TypeScript and Rust clients are generated and
  version-pinned (I-16).
- `apps/shell-*` may contain configuration, packaging scripts and thin adapter glue only. CI fails if feature
  code appears there (I-01; enforced by `invariants:check` INV-SHELL in the local K2 merge gate, see
  [ADR-0018](../adr/0018-ci-self-hosted-manual-local-merge-gate.md)).
- Feature modules depend on the application layer, never directly on network or database code. One state
  flow.
- No secrets in the repository. No new dependency without license/size/security review. Typed, localized
  error messages. Logs carry request IDs, never payloads.

<sub>Blueprint §18.1</sub>

## Workflow

- **Branches and review:** protected main branch, small reviewed pull requests.
- **CI:** the blueprint requires mandatory CI and a CI matrix: web (three browser engines), Electron on
  macOS/Windows/Linux, Capacitor iOS and Android builds, backend tests with PostgreSQL and Stalwart.
  [ADR-0018](../adr/0018-ci-self-hosted-manual-local-merge-gate.md) replaces hosted/mandatory CI and the CI
  build matrix with the local K2 merge gate (`verify:batch` + `verify:smoke`) plus manually dispatched
  self-hosted CI; mobile/Apple builds are never in CI (I-18). Layers: [verification](verification.md).
- **Commits and ADRs:** conventional commits and an ADR for every architectural deviation.
- **Toolchains:** pinned (Node, package manager, Rust).
- **Release artifacts:** hashes, SBOM and provenance signing.
- **Environments:** dev/staging/prod are isolated with separate OAuth registrations, push credentials, payment
  sandbox and model registry.
- **Change safety:** feature flags, model and automation canaries, kill switches, reversible migrations where
  possible, announced API deprecation windows.

<sub>Blueprint §18.2</sub>

## Feature Definition of Done

A feature is done when: user acceptance criterion, provider capability behavior, offline/failure behavior,
tenant authorization, privacy/logging rules, tests on every surface, localization (English + Turkish),
accessibility, documentation, performance impact and migrations are all verified. Placeholders and stubs are
never marked production-complete. No benchmark is invented; test commands and results are recorded. Work
proceeds one coherent vertical slice at a time. Nobody (human or automated) purchases services, handles real
credentials in plaintext, publishes to stores or mutates production without explicit owner approval. If a
dependency or provider gate fails, record an ADR and a fallback; never silently drop a requirement.

The per-task and per-phase Definition of Done for the TODO workflow lives in [`AGENTS.md`](../../AGENTS.md).

<sub>Blueprint §18.4</sub>
