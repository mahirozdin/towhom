# Frozen blueprint

`email-client-blueprint-v2.0.md` is the product and technical blueprint v2.0 (decision date 1 December 2026),
copied byte for byte from the owner's source file on 2026-12-03. Its sha256 is recorded in `SHA256SUMS` and
checked by `npm run blueprint:check`.

## Why it is frozen

The blueprint is the record of what the owner decided at a point in time. If it were edited as the project
evolves, nobody could tell an original decision from a later change. So:

- **Never edit the blueprint file** (invariant I-17). A typo is not an exception.
- A deviation from it is an **ADR** in [docs/adr/](../adr/README.md), with context, decision, alternatives,
  consequences and enforcement.
- The **living documents** under `docs/` carry the current truth. Each blueprint section maps to its living
  document in the [traceability matrix](../reference/blueprint-map.md); `npm run docs:check` proves the
  mapping has no gaps.
- A future blueprint version is added next to this one as a new file with its own checksum line; it does not
  replace this file.

## Known differences between the blueprint and this repository

| Blueprint | Repository | Record |
|---|---|---|
| Working codename "Email Client", brand TBD | Product name **ToWhom** | [ADR-0017](../adr/0017-brand-towhom-and-public-repository.md) |
| One source-available license (D-22), never called "open source" | **AGPL-3.0-only**, open source; copyright BUBIAPPS BILGI TEKNOLOJILERI ARGE LTD. STI. | [ADR-0014](../adr/0014-license-cla-dependency-policy.md) |
| Repository private until the license text is fixed (G-10) | Public from day one; the license was fixed before publication | [ADR-0017](../adr/0017-brand-towhom-and-public-repository.md) |
| `docs/BLUEPRINT.md`, repository root `email-client/` | `docs/blueprint/` (frozen + checksum), root `towhom/` | [ADR-0016](../adr/0016-project-system.md) |
| Phases P0–P8 | `TODO.md` phases P0–P19 (finer split, same order) | [implementation plan](../reference/implementation-plan.md) |
| Mandatory CI with a build matrix including mobile and desktop builds | Local K2 merge gate; self-hosted, manually dispatched CI | [ADR-0018](../adr/0018-ci-self-hosted-manual-local-merge-gate.md) |
