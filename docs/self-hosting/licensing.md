# Licensing

> Last updated: 2026-12-09 — P4.10
> Source: blueprint §15.1, superseded in part by owner decision 2026-12-03 ([ADR-0014](../adr/0014-license-cla-dependency-policy.md)) · Owner of: the project license (AGPL-3.0-only), copyright holder, what users may do, trademark, service contract vs license gating, LICENSE/NOTICE/SPDX, dependency license policy, contributor agreement status

Enforced by invariant **I-13**. Decision record: [ADR-0014](../adr/0014-license-cla-dependency-policy.md)
(license accepted 2026-12-03; contributor agreement pending, remainder of gate G-10). Owner decisions in the
[decision log](../reference/decisions.md).

## License

**[DECISION] ToWhom is open source under the GNU Affero General Public License v3.0** (SPDX `AGPL-3.0-only`).
The license covers the entire repository: client, backend, shared code and docs.

- **Copyright holder:** BUBIAPPS BILGI TEKNOLOJILERI ARGE LTD. STI.
- Owner decision 2026-12-03; it replaces the blueprint's source-available license
  ([historical section below](#what-the-blueprint-originally-specified-superseded-2026-12-03)).
- The repository is public from day one ([ADR-0017](../adr/0017-brand-towhom-and-public-repository.md)); the
  license was fixed before publication.

## What you may do

- Use, modify and self-host ToWhom, for personal, internal business or any other purpose.
- Offer ToWhom as a network service or commercially, **provided you comply with the AGPL** — in particular,
  you must offer the corresponding source of your modified version to the users of your network service.
- The blueprint's "no commercial productization by others" no longer holds.

## Trademark

The trademark "ToWhom" and the logo are **not** licensed by the AGPL. The source license does not grant the
right to use the name or logo for your own product or service.

## Service contract vs license gating

The official cloud's paid plans are a service contract, not license gating: a self-hosted instance has no
feature or usage limits and does not depend on any proprietary control plane. Plans themselves are described
in the [commercial model](../product/commercial-model.md).

BUBIAPPS, as copyright holder, may grant separate commercial licenses for code it owns.

## LICENSE, NOTICE and SPDX

- `LICENSE` at the repository root holds the unmodified AGPL v3 text.
- `NOTICE` holds the copyright line and third-party attributions.
- Every source file carries `SPDX-License-Identifier: AGPL-3.0-only`.
- Machine-checked by `invariants:check` **INV-LICENSE** (LICENSE header, manifest license field, SPDX headers,
  no stale license wording in public-facing files).

## Dependency policy

Unchanged from the blueprint for now:

- Only permissive or weak-copyleft dependencies: MIT, Apache-2.0, BSD, ISC, Zlib, MPL-2.0 as an unmodified
  library.
- No GPL, AGPL or SSPL code linked into the product.
- Every new dependency passes license, size and security review.
- Model weights and datasets have their own license review (see the
  [decision engine](../architecture/decision-engine.md) for model selection).
- The AGPL would technically permit GPLv3/AGPLv3-compatible dependencies. Relaxing the policy is an owner
  decision that requires an ADR; until then the policy keeps the copyright holder's ability to grant separate
  commercial licenses.

### Dependency license audit

`python3 tools/license-audit/license_audit.py` (P3.05; `npm run license:audit`, in every K2 since P4.10) audits
every resolved dependency of every tracked `package-lock.json`, `pnpm-lock.yaml` (P4.10: license from the
installed `package.json` in `node_modules/.pnpm`, else the npm registry for a package built for another OS;
`--no-registry` leaves those unlisted) and every Cargo project with a `Cargo.lock` (`cargo metadata --locked`, all targets, dev
dependencies included) against `tools/license-audit/policy.json`:

| Verdict | Licenses | Result |
|---|---|---|
| allowed | MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, Zlib, MPL-2.0 | pass |
| permissive | 0BSD, MIT-0, Unlicense, CC0-1.0, BSL-1.0, BlueOak-1.0.0, Unicode-3.0, Unicode-DFS-2016, CDLA-Permissive-2.0, Python-2.0 | pass, listed for `NOTICE` attribution |
| exception | an unlisted license reviewed by hand: exact ecosystem + name + version + license entry with a reason | pass |
| unlisted | anything else: unknown, missing or malformed (e.g. EPL-2.0, CC-BY-4.0, custom text) | **fail** until reviewed |
| denied | `GPL-*`, `AGPL-*`, `LGPL-*`, `SSPL-*` with no non-denied alternative | **fail**; no exception, only an ADR |

`OR` takes the best alternative (`GPL-2.0-only OR MIT` passes), `AND` the worst, legacy `MIT/Apache-2.0`
means `OR`, and `X WITH exception` is judged by `X`. Own code (npm root and workspace packages, Cargo workspace
members) is skipped. The permissive tier reads the policy's "permissive" class literally; the named families
stay the default. Exit codes: 0 pass, 1 violation, 2 input error (no lockfile, an unsupported lockfile such as
`yarn.lock`, a `cargo metadata` failure, the registry unreachable). First run (2026-12-09): 551 packages from the
four spike lockfiles, 514 allowed, 37 permissive, 0 unlisted, 0 denied. With the product lockfiles (P4.10,
2026-12-09): 699 packages from six sources, 661 allowed, 37 permissive, 1 exception, 0 unlisted, 0 denied.

Reviewed exceptions (`policy.json`): `caniuse-lite` 1.0.30001832 (`CC-BY-4.0`): browser-support data read at
build time by browserslist (through `@babel/core` in `@vitejs/plugin-react`), a dev dependency that is never in
the client bundle; CC-BY-4.0 is a permissive attribution licence for data. A new version is reviewed again.

## Contributor agreement

- **Status: open (remainder of gate G-10).** The blueprint made a Contributor License Agreement mandatory. The
  owner has not yet decided which contributor agreement applies under the AGPL (CLA, DCO, or inbound=outbound
  without an agreement).
- Until the owner decides and the text exists, the blueprint rule stays in force: **no external contribution
  is merged.** Tracked as owner manual task M04 in `TODO.md` and in the [open items](../reference/open-items.md).
- **Options and recommendation (P3.06, 2026-12-09):** CLA (licence grant or assignment) vs DCO vs no
  agreement, compared on separate commercial licensing, relicensing, provenance and contributor friction, in
  [ADR-0014](../adr/0014-license-cla-dependency-policy.md#contributor-agreement-options-g-10-p306). The
  recommendation for M04 is a CLA as a licence grant (Apache ICLA/CCLA based, with an outbound promise to keep
  contributions available under `AGPL-3.0-only`) plus `Signed-off-by:`; fallback DCO. With a DCO or no
  agreement, contributed code stays inbound=outbound and cannot be included in a separate commercial licence.

## What the blueprint originally specified (superseded 2026-12-03)

> Historical record of blueprint §15.1 and owner decision D-22. The license class, the proposed license texts
> and the terminology rule below were **superseded by owner decision 2026-12-03**
> ([ADR-0014](../adr/0014-license-cla-dependency-policy.md)) and no longer apply. The CLA rationale is kept
> because the contributor agreement question is still open.

### License decision (superseded)

**[DECISION] One license for the whole project** (client, backend, shared code, docs):

- source code is public;
- use is **free for individuals and for organizations' own internal use**;
- modification is allowed;
- **commercial productization by others is not allowed** — no selling the software, no paid hosting or
  managed service built on it, no embedding it in a commercial offering.

<sub>Blueprint §15.1</sub>

### License text (superseded)

- **[PROPOSED] License text:** terms of the *Sustainable Use License 1.0* class (use and modification only for
  your own internal business purposes or for non-commercial/personal use; distribution only free of charge
  for non-commercial purposes).
- **Fallback** if that text cannot be reused cleanly: *PolyForm Shield 1.0.0* (everything allowed except
  competing with the licensor's products).
- Blueprint wording: "The exact text is fixed before the repository becomes public (gate G-10)."

<sub>Blueprint §15.1</sub>

### Terminology rule (superseded)

- The blueprint's license class was *source-available* (also called fair-code), not OSI-approved open source.
- Product, repository and marketing copy had to say "source-available" and "self-hostable", never "open
  source".

<sub>Blueprint §15.1</sub>

### Contributor License Agreement (blueprint rationale)

- **A Contributor License Agreement is mandatory.**
- Without it the owner would be bound by the same restrictions on contributed code and could not operate the
  paid official cloud or grant commercial licenses.
- No external contribution is merged without a signed CLA.

<sub>Blueprint §15.1</sub>

### Dependency policy and files (blueprint wording)

- Only permissive or weak-copyleft dependencies that are compatible with a restrictive outbound license:
  MIT, Apache-2.0, BSD, ISC, Zlib, MPL-2.0 as an unmodified library. No GPL, AGPL or SSPL code linked into the
  product. Every new dependency passes license, size and security review. Model weights and datasets have
  their own license review.
- Single `LICENSE` file at the repository root; SPDX identifiers in source headers; `NOTICE` for third-party
  attributions. The trademark is separate from the source license. The owner may grant separate commercial
  licenses.
- The official cloud's paid plans are a service contract, not license gating.

<sub>Blueprint §15.1</sub>
