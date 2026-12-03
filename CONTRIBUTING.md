# Contributing to ToWhom

Thank you for your interest. Please read this short page before opening anything.

## Where the project stands

ToWhom is at the **design stage**: the repository holds the frozen product blueprint, living documents, ADRs and
the task plan, but no product code yet.

ToWhom is **open source** under the GNU Affero General Public License v3.0 (`AGPL-3.0-only`; see
[LICENSE](LICENSE), [NOTICE](NOTICE) and [docs/self-hosting/licensing.md](docs/self-hosting/licensing.md)).
Contributions are accepted under `AGPL-3.0-only`. Which **contributor agreement** applies (a Contributor License
Agreement, a Developer Certificate of Origin, or none) is still an open owner decision (remainder of release
gate G-10). Until it is decided and its text exists, **external pull requests cannot be merged**.

## What is welcome today

- **Issues and discussions** with feedback on the [blueprint](docs/blueprint/email-client-blueprint-v2.0.md) and
  the [documentation](docs/README.md): unclear contracts, contradictions, missing failure cases, security
  concerns about the design.
- Security problems go through private reporting, never a public issue: see [SECURITY.md](SECURITY.md).

## Rules for any change

- **English** for code, identifiers, documentation and commit messages. User-facing strings are localized in
  English and Turkish.
- **Conventional commits** (`feat: …`, `fix: …`, `docs: …`, `chore: …`).
- **Deviations from the blueprint are ADRs.** The frozen blueprint is never edited; record the decision in
  [docs/adr/](docs/adr/README.md).
- **SPDX header:** every new source file starts with `SPDX-License-Identifier: AGPL-3.0-only` (checked by
  `invariants:check` INV-LICENSE).
- **Dependencies:** permissive or weak-copyleft licenses only (MIT, Apache-2.0, BSD, ISC, Zlib, MPL-2.0 as an
  unmodified library); no GPL, AGPL or SSPL code linked into the product, unless an ADR changes the policy. Every
  new dependency passes a license, size and security review.
- **Documents change with the code** in the same commit: [doc protocol](docs/development/doc-protocol.md).
- **The binding contract** for agents and contributors — invariants, critical paths, Definition of Done — is
  [AGENTS.md](AGENTS.md).

## Running the gates

```bash
npm run docs:check     # documentation, traceability and size budgets
npm run verify:batch   # the full local gate set (merge gate)
```

All commands: [docs/development/commands.md](docs/development/commands.md). Setup:
[docs/development/setup.md](docs/development/setup.md).
