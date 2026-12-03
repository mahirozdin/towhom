# Contributing to ToWhom

Thank you for your interest. Please read this short page before opening anything.

## Where the project stands

ToWhom is at the **design stage**: the repository holds the frozen product blueprint, living documents, ADRs and
the task plan, but no product code yet.

ToWhom is **source-available** (see [LICENSE](LICENSE) and
[docs/self-hosting/licensing.md](docs/self-hosting/licensing.md)). A **Contributor License Agreement (CLA) will be
mandatory** for every external contribution: without it the owner would be bound by the same restrictions on
contributed code and could not operate the paid official cloud or grant commercial licenses. The CLA text does
not exist yet (release gate G-10), so **external pull requests cannot be merged for now**.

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
- **Dependencies:** permissive or weak-copyleft licenses only (MIT, Apache-2.0, BSD, ISC, Zlib, MPL-2.0 as an
  unmodified library); no GPL, AGPL or SSPL code. Every new dependency passes a license, size and security review.
- **Terminology:** describe ToWhom as "source-available" and "self-hostable", never as "open source". <!-- terminology-ok -->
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
