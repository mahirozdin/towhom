# ADR-0014: Project license, CLA, dependency policy

- **Status:** Accepted (owner, 2026-12-03) — license AGPL-3.0-only; G-10 dependency audit pass; contributor agreement pending M04
- **Date:** 2026-12-03
- **Sources:** owner decision 2026-12-03; supersedes blueprint D-22, §15.1 (license class, proposed texts,
  terminology rule), the word "source-available" in D-01/§1.1, the §20.2 row "Exact license text" and the
  §20.3 source-available risk row; still follows blueprint §15.1 (CLA, dependency policy), §0.3, §10.2,
  §14.1, §18.1, §19.1 (G-10), §21 (R17), §19.3 (ADR-014)
- **Invariants:** I-13

## Context

- The blueprint (owner decision D-22, §15.1) chose one project-wide *source-available* license: public source,
  free for personal use and for organizations' own internal use, modification allowed, **no commercial
  productization by others**. Proposed texts were the Sustainable Use License 1.0 class with PolyForm Shield
  1.0.0 as fallback; copy had to say "source-available", never "open source"; a CLA was mandatory; the exact
  text was gate G-10 and the repository was to stay private until it was fixed. The full original wording is
  kept in [licensing](../self-hosting/licensing.md#what-the-blueprint-originally-specified-superseded-2026-12-03).
- v1.0 used Apache-2.0 for the client and AGPL-3.0 for the backend; v2.0 replaced this with one project-wide
  license (blueprint §0.3).
- The repository is public from day one ([ADR-0017](0017-brand-towhom-and-public-repository.md)).
- On 2026-12-03 the owner replaced the source-available license with the GNU Affero General Public License
  v3.0 for the entire repository. This resolves the license part of gate G-10; the CLA part remains open.
- Model weights and datasets carry their own licenses (blueprint §10.2).

## Decision

Detail: [licensing](../self-hosting/licensing.md).

- **[DECISION] One license for the whole repository** (client, backend, shared code, docs): **GNU Affero
  General Public License v3.0, SPDX `AGPL-3.0-only`.** Copyright holder: **BUBIAPPS BILGI TEKNOLOJILERI ARGE
  LTD. STI.**
- **Open source.** Because of this license ToWhom is described as **open source** everywhere; the blueprint's
  "say source-available, never open source" rule is withdrawn. Positioning sentence: *One fast, AI-native
  email client for all of your accounts — open source, self-hostable, and an auditable gateway for AI agents.*
- **Files.** `LICENSE` holds the unmodified AGPL v3 text; `NOTICE` holds the copyright line and third-party
  attributions; every source file carries `SPDX-License-Identifier: AGPL-3.0-only`.
- **What others may do.** Anyone may use, modify, self-host and also offer ToWhom as a network service or
  commercially, **provided they comply with the AGPL** — in particular, offering the corresponding source of
  their modified version to the users of the network service. The blueprint's "no commercial productization
  by others" no longer holds.
- **Unchanged.** The trademark "ToWhom" and the logo are not licensed by the AGPL. Paid official-cloud plans
  are a service contract, not license gating: a self-hosted instance has no feature or usage limits and
  depends on no proprietary control plane ([ADR-0012](0012-billing-credits-entitlements.md)). BUBIAPPS, as
  copyright holder, may grant separate commercial licenses for code it owns.
- **CLA — open (remainder of G-10).** The blueprint made a Contributor License Agreement mandatory. The owner
  has not revisited this under the AGPL. Until the owner decides (CLA vs DCO vs inbound=outbound without an
  agreement) and the text exists, the blueprint rule stays in force: **no external contribution is merged.**
  This is an open item (`TODO.md` M04), not a decision.
- **[DESIGN] Dependency policy — unchanged for now:** only permissive or weak-copyleft dependencies (MIT,
  Apache-2.0, BSD, ISC, Zlib, MPL-2.0 as an unmodified library). No GPL, AGPL or SSPL code linked into the
  product. Every new dependency passes license, size and security review. Model weights and datasets have
  their own license review; decision-model weights need redistribution rights compatible with the project
  license ([ADR-0008](0008-decision-model.md)).
  - The AGPL would technically permit GPLv3/AGPLv3-compatible dependencies. Relaxing the policy is an owner
    decision that requires an ADR; until then the policy keeps the copyright holder's ability to grant
    separate commercial licenses.
- **Repository visibility.** Public from day one ([ADR-0017](0017-brand-towhom-and-public-repository.md));
  the license was fixed before publication, so no provisional notice exists.

### Pending (G-10 remainder)

| Field | Content |
|---|---|
| Question | Contributor agreement under AGPL-3.0-only (CLA / DCO / none) and its wording; dependency license audit |
| Evidence required | Owner decision and text for the contributor agreement (`TODO.md` M04, P3.06–P3.07); a dependency license audit (`tools/license-audit`, P3.05) with no GPL/AGPL/SSPL linkage |
| Resolved | License text: AGPL-3.0-only, owner decision 2026-12-03 (this ADR); dependency audit tool `tools/license-audit` (P3.05, 2026-12-09) |
| Result | Partial — dependency audit pass: 551 packages in the four spike lockfiles, 0 unlisted, 0 denied (a deliberate GPL-3.0-only npm package and Cargo crate fail it); contributor agreement still open (M04), options and recommendation below (P3.06, 2026-12-09) |

### Contributor agreement options (G-10, P3.06)

Input for owner task M04. This is an options analysis, not a decision and not legal advice: the chosen text
needs the owner's legal review before P3.07 applies it. Until M04 is done, no external contribution is merged.

**Starting facts.**

- BUBIAPPS owns the copyright in the code it writes, so today it can license that code to anyone on any terms
  (the "separate commercial licenses" this ADR keeps open). It cannot do so for code it does not own.
- Without an agreement, a contribution arrives **inbound=outbound**: the contributor keeps the copyright and
  licenses it under the project license only (GitHub Terms of Service §D.6 states this default for public
  repositories). BUBIAPPS is then bound by `AGPL-3.0-only` for that code like everyone else.
- The license is `AGPL-3.0-only`, not "or later": moving to any other license, including a future AGPL
  version, needs the consent of every copyright holder whose code is in the tree, unless an agreement grants
  that right in advance.
- The official cloud runs the same AGPL code. If it contains contributed code that BUBIAPPS changed, AGPL §13
  obliges BUBIAPPS to offer that modified source to the cloud's users; with a CLA licence grant it is not
  bound. [ADR-0012](0012-billing-credits-entitlements.md) already rules out a proprietary control plane, so
  this mainly limits closed cloud-only code.
- The dependency policy (no GPL-family linkage) exists to keep separate commercial licensing possible; it only
  pays off if contributed code is relicensable too.

| Option | What the contributor does | Separate commercial license | Relicensing later | Provenance record | Contributor friction | Setup work (P3.07) |
|---|---|---|---|---|---|---|
| **CLA, licence grant** (Apache ICLA/CCLA style: contributor keeps copyright, grants BUBIAPPS a broad, sublicensable, irrevocable copyright and patent licence) | Signs once (individual; employer signs a corporate CLA) | Yes, for all code incl. contributions | Yes (BUBIAPPS can sublicense under other terms) | Signed agreement + representation that the contributor may grant it | Highest: some contributors and companies refuse CLAs, especially under copyleft | `CLA.md` (ICLA + CCLA), a signature record and a check before merge; owner legal review |
| **CLA, copyright assignment** (FSF style) | Signs an assignment | Yes | Yes | Strongest | Highest; assignment is widely disliked and needs per-country formalities | As above, plus assignment paperwork |
| **DCO** (Developer Certificate of Origin 1.1, `Signed-off-by:` on each commit) | Adds a sign-off line per commit | **No** for contributed code: inbound=outbound under `AGPL-3.0-only` | Only with every contributor's consent | Per-commit attestation of the right to submit | Low; familiar from Linux and many foundations | `Signed-off-by` check in the local merge gate (CI is manual-only, [ADR-0018](0018-ci-self-hosted-manual-local-merge-gate.md)); no signature store |
| **No agreement** (plain inbound=outbound) | Nothing | **No** for contributed code | Only with every contributor's consent | None beyond the PR itself | Lowest | None beyond `CONTRIBUTING.md` wording |

**Consequences for separate commercial licensing.** With a DCO or no agreement, every merged external change
narrows what BUBIAPPS can license commercially: a commercial licence would have to exclude or rewrite that
code, and tracking which lines are relicensable becomes a permanent cost. A CLA keeps the whole tree
relicensable at the cost of fewer and slower outside contributions. The blueprint's original reason for a
mandatory CLA (§15.1: run the official cloud and grant commercial licences without being bound on contributed
code) still applies under the AGPL, while its other reason — the non-commercial source-available terms — no
longer exists.

**[RECOMMENDATION] for M04 (owner decides):** a **CLA as a licence grant, not an assignment**, based on the
Apache ICLA and CCLA texts, with:

- a sublicensing right broad enough for separate commercial licences and for a future license change;
- an outbound promise that every contribution stays available under `AGPL-3.0-only` (or a later OSI-approved
  license) in the public repository, which answers the main community objection to CLAs;
- a DCO-style `Signed-off-by:` on commits in addition, as a cheap per-commit provenance record;
- the signature record and its check living in the repository and the local merge gate (owner review K4),
  so no hosted CI or third-party signing service is required; a hosted CLA bot is an owner choice, not a
  dependency.

Fallback if the owner rejects a CLA: **DCO**, with the consequence recorded in this ADR that separate
commercial licences cover only BUBIAPPS-owned code. "No agreement" is not recommended: it gives up both
relicensing and provenance for almost no saving over a DCO.

## Alternatives

- **v1.0 split license (client Apache-2.0, backend AGPL-3.0)** — superseded by the blueprint's single-license
  decision (D-22) and now by this ADR's single AGPL-3.0-only license.
- **The blueprint's source-available class** (Sustainable Use License 1.0 class; fallback PolyForm Shield
  1.0.0) — rejected by the owner on 2026-12-03 in favour of an OSI-approved copyleft license that lets ToWhom
  be called open source.

## Consequences

- Third parties may host ToWhom commercially or offer it as a network service, as long as they meet the AGPL
  obligations (corresponding source of modified versions offered to network users). The blueprint's "no
  commercial productization by others" no longer holds.
- ToWhom can be described and discovered as an open-source email client; product, repository and marketing
  copy say "open source" and "self-hostable".
- The blueprint risk row "source-available license reduces community adoption and blocks GPL-family
  dependencies" no longer applies as written ([risks](../reference/risks.md)); GPL-family dependencies stay
  excluded by policy, not by license incompatibility.
- No external contribution can be merged until the contributor agreement decision is made and its text exists.
- Candidate crates and packages must still pass the license check at feasibility.

## Enforcement

- `invariants:check` **INV-LICENSE**: `LICENSE` header is the AGPL v3 text, the manifest license field is
  `AGPL-3.0-only`, source files carry the SPDX header, and stale wording ("source-available", "fair-code",
  "all rights reserved") does not reappear in public-facing files.
- License audit gate (dependency license allowlist across npm and Cargo lockfiles): `tools/license-audit` (P3.05;
  verdicts in [licensing](../self-hosting/licensing.md#dependency-license-audit)),
  wired into `verify:batch` in P4.10.
- Contributor agreement: open owner manual task M04 (`TODO.md`); until it is done, no external pull request is
  merged (`CONTRIBUTING.md`, owner review K4).
