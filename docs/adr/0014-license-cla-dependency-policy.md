# ADR-0014: Project license, CLA, dependency policy

- **Status:** Accepted (class); exact text pending G-10
- **Date:** 2026-12-03
- **Sources:** blueprint §15.1, §0.3, §10.2, §14.1, §18.1, §19.1 (G-10), §20.2, §20.3, §21 (R17), §19.3 (ADR-014); owner decision D-22
- **Invariants:** I-13

## Context

- The owner wants public source that individuals and organizations can use and self-host for free, while the
  owner alone may run the paid official cloud and grant commercial licenses (D-22,
  [licensing](../self-hosting/licensing.md), blueprint §15.1).
- v1.0 used Apache-2.0 for the client and AGPL-3.0 for the backend; v2.0 replaces this with one
  project-wide license (blueprint §0.3).
- A restrictive outbound license is incompatible with GPL-family code and with contributions accepted under
  the same restrictions; model weights and datasets carry their own licenses (blueprint §10.2).

## Decision

Detail: [licensing](../self-hosting/licensing.md).

- **[DECISION] One license for the whole project** (client, backend, shared code, docs): source is public; use
  is free for individuals and for organizations' own internal use; modification is allowed; commercial
  productization by others is not allowed (no selling the software, no paid hosting or managed service built on
  it, no embedding it in a commercial offering).
- **[PROPOSED] License text:** terms of the *Sustainable Use License 1.0* class; fallback *PolyForm Shield
  1.0.0* if that text cannot be reused cleanly. The exact text is fixed by gate G-10.
- **Terminology:** the class is *source-available* (fair-code); it is not OSI-approved open source. <!-- terminology-ok -->
  Product, repository and marketing copy say "source-available" and "self-hostable" (I-13).
- **CLA mandatory.** No external contribution is merged without a signed CLA.
- **[DESIGN] Dependency policy:** only permissive or weak-copyleft dependencies compatible with a restrictive
  outbound license (MIT, Apache-2.0, BSD, ISC, Zlib, MPL-2.0 as an unmodified library). No GPL, AGPL or SSPL
  code linked into the product. Every new dependency passes license, size and security review. Model weights
  and datasets have their own license review; decision-model weights need redistribution rights compatible
  with the project license ([ADR-0008](0008-decision-model.md)).
- **Files.** Single `LICENSE` at the repository root, SPDX identifiers in source headers, `NOTICE` for
  third-party attributions. The trademark is separate from the source license; the owner may grant separate
  commercial licenses.
- **No license gating.** Paid official-cloud plans are a service contract; a self-hosted instance has no
  feature or usage limits and depends on no proprietary control plane
  ([ADR-0012](0012-billing-credits-entitlements.md)).
- **Repository visibility** before G-10 closes is governed by
  [ADR-0017](0017-brand-towhom-and-public-repository.md) (public from day one with a provisional notice).

### Pending evidence (G-10)

| Field | Content |
|---|---|
| Question | Final license text, CLA and dependency audit |
| Evidence required | Canonical Sustainable Use License text located and verified (R17) and reusable cleanly, or PolyForm Shield 1.0.0 chosen; CLA wording; a dependency license audit with no GPL/AGPL/SSPL linkage |
| Blueprint fallback | "— (blocks making the repository public)"; replaced for visibility by ADR-0017: provisional all-rights-reserved `LICENSE` until this gate closes |
| Result | Not yet run |

## Alternatives

- **v1.0 split license (client Apache-2.0, backend AGPL-3.0)** — superseded by D-22.
- **An OSI-approved license** — rejected: it would allow commercial productization by others.
- **No CLA** — rejected: the owner would be bound by the same restrictions on contributed code and could not
  operate the paid official cloud or grant commercial licenses.

## Consequences

- A source-available license reduces community adoption and blocks GPL-family dependencies (Medium risk,
  [risks](../reference/risks.md)); candidate crates and packages must pass the license check at feasibility.
- The CLA adds friction for outside contributors.
- Until G-10 closes, third parties have no usage rights ([ADR-0017](0017-brand-towhom-and-public-repository.md)).

## Enforcement

- `invariants:check` **INV-TERMS** blocks "open source" wording for ToWhom (marker-based exceptions only). <!-- terminology-ok -->
- License audit gate (dependency license allowlist across npm and Cargo lockfiles) wired in `TODO.md` P4
  (Foundation gate wiring); part of `verify:batch`.
- G-10 task in `TODO.md` P3 fills the evidence table above and replaces the provisional `LICENSE`.
- CLA check before merging external contributions: `CONTRIBUTING.md` and owner review (K4).
