# ADR-0017: Brand "ToWhom" and public repository from day one

- **Status:** Accepted (owner, 2026-12-03)
- **Date:** 2026-12-03
- **Sources:** owner decisions 2026-12-03 (name, public repository, AGPL-3.0-only license per [ADR-0014](0014-license-cla-dependency-policy.md)); resolves the name part of D-03; replaces the blueprint default "repository stays private until the license text is fixed" (§15.1, §20.2)
- **Invariants:** I-13

## Context

- The blueprint ships under the working codename "Email Client" with brand TBD (D-03: short, memorable, with
  an available exact-match .com) ([open items](../reference/open-items.md)).
- Blueprint §15.1 and §20.2 keep the repository private until the exact license text is fixed (G-10,
  [ADR-0014](0014-license-cla-dependency-policy.md)).
- On 2026-12-03 the owner fixed the license as AGPL-3.0-only before publication
  ([ADR-0014](0014-license-cla-dependency-policy.md)), so the license part of G-10 is resolved.
- The owner wants the project discoverable from day one as a next-generation, open-source, AI, agentic email
  client.

## Decision

- **Name.** The product name is **ToWhom** (owner decision 2026-12-03). This resolves the name part of D-03.
  The exact-match .com domain and the trademark check remain open owner tasks; nobody but the owner buys
  domains.
- **Repository.** `github.com/mahirozdin/towhom` is **public from day one** under **AGPL-3.0-only**
  ([ADR-0014](0014-license-cla-dependency-policy.md)). The license was fixed before publication, so the
  repository no longer deviates from the G-10 ordering "license text fixed before the repository becomes
  public".
- **Safeguards:**
  - No external contributions are merged before the contributor agreement decision (remainder of G-10,
    `TODO.md` M04).
  - README and all copy describe ToWhom as "open source" and "self-hostable" (I-13,
    [licensing](../self-hosting/licensing.md)).
  - No secrets, no real credentials and no customer data in the repository.
  - The blueprint — including pricing assumptions and accepted risks — is intentionally public.
- **Living docs** write "ToWhom" where the blueprint says "Email Client" or "the product" as a name; technical
  wording and the frozen blueprint stay unchanged.

## Alternatives

- **Keep the repository private until G-10 (blueprint default)** — rejected by the owner: discoverability
  from day one matters; the license was fixed (AGPL-3.0-only) before publication instead.
- **Keep the neutral codename** — rejected: the name is chosen.

## Consequences

- Third parties have the rights the AGPL grants from the first public commit
  ([ADR-0014](0014-license-cla-dependency-policy.md)); the trademark is not licensed.
- Discoverability: the project can be found as an open-source, self-hostable, AI and agentic email client.
- The internal risk register, pricing assumptions and accepted risks are public.
- A public repository with self-hosted CI runners is safe only without PR triggers
  ([ADR-0018](0018-ci-self-hosted-manual-local-merge-gate.md)).
- The exact-match .com domain and the trademark check are still open ([open items](../reference/open-items.md)).

## Enforcement

- `invariants:check` **INV-LICENSE** (AGPL `LICENSE`, manifest license field, SPDX headers, no stale license
  wording in public-facing files).
- `invariants:check` **INV-SECRETS** (real-looking keys, private key blocks, long hex strings).
- Contributor agreement: G-10 tasks P3.06–P3.07 and owner manual task M04 in `TODO.md`.
- Domain purchase and trademark check: owner manual tasks in `TODO.md` (K4/manual table).
