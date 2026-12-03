# Licensing

> Last updated: 2026-12-03 — P0.02
> Source: blueprint §15.1 · Owner of: the project-wide license decision, license text class, terminology rule, CLA, dependency license policy, LICENSE/NOTICE/SPDX, service contract vs license gating

Enforced by invariant **I-13**. Decision record: [ADR-0014](../adr/0014-license-cla-dependency-policy.md)
(class accepted; exact text pending gate G-10). Owner decision D-22 in the [decision log](../reference/decisions.md).

## License decision

**[DECISION] One license for the whole project** (client, backend, shared code, docs):

- source code is public;
- use is **free for individuals and for organizations' own internal use**;
- modification is allowed;
- **commercial productization by others is not allowed** — no selling the software, no paid hosting or
  managed service built on it, no embedding it in a commercial offering.

<sub>Blueprint §15.1</sub>

## License text

- **[PROPOSED] License text:** terms of the *Sustainable Use License 1.0* class (use and modification only for
  your own internal business purposes or for non-commercial/personal use; distribution only free of charge
  for non-commercial purposes).
- **Fallback** if that text cannot be reused cleanly: *PolyForm Shield 1.0.0* (everything allowed except
  competing with the licensor's products).
- Blueprint wording: "The exact text is fixed before the repository becomes public (gate G-10)." Gate G-10
  (final license text, CLA and dependency audit) is tracked in the
  [implementation plan](../reference/implementation-plan.md) and the [open items](../reference/open-items.md).

<sub>Blueprint §15.1</sub>

## Current repository status

The repository is **public from day one** by owner decision
([ADR-0017](../adr/0017-brand-towhom-and-public-repository.md)), which deviates from the blueprint's
"fixed before the repository becomes public" ordering. The exact license text is still pending gate G-10.
Until the final text is committed, the `LICENSE` file carries a provisional all-rights-reserved notice.

## Terminology rule

- This license class is *source-available* (also called fair-code).
- It is **not** OSI-approved open source. <!-- terminology-ok -->
- Product, repository and marketing copy must say "source-available" and "self-hostable", never "open source". <!-- terminology-ok -->
- The rule is machine-checked by `invariants:check` (INV-TERMS, invariant I-13).

<sub>Blueprint §15.1</sub>

## Contributor License Agreement

- **A Contributor License Agreement is mandatory.**
- Without it the owner would be bound by the same restrictions on contributed code and could not operate the
  paid official cloud or grant commercial licenses.
- No external contribution is merged without a signed CLA.

<sub>Blueprint §15.1</sub>

## Dependency policy

- Only permissive or weak-copyleft dependencies that are compatible with a restrictive outbound license:
  MIT, Apache-2.0, BSD, ISC, Zlib, MPL-2.0 as an unmodified library.
- No GPL, AGPL or SSPL code linked into the product.
- Every new dependency passes license, size and security review.
- Model weights and datasets have their own license review (see the
  [decision engine](../architecture/decision-engine.md) for model selection).

<sub>Blueprint §15.1</sub>

## LICENSE, NOTICE and SPDX

- Single `LICENSE` file at the repository root.
- SPDX identifiers in source headers.
- `NOTICE` for third-party attributions.
- The trademark is separate from the source license.
- The owner may grant separate commercial licenses.

<sub>Blueprint §15.1</sub>

## Service contract vs license gating

The official cloud's paid plans are a service contract, not license gating: a self-hosted instance has no
feature or usage limits and does not depend on any proprietary control plane. Plans themselves are described
in the [commercial model](../product/commercial-model.md).

<sub>Blueprint §15.1</sub>
