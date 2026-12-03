# ADR-0018: CI: self-hosted, manual dispatch; local K2 is the merge gate

- **Status:** Accepted (owner standing rule)
- **Date:** 2026-12-03
- **Sources:** owner standing rule for all projects; deviates from blueprint §18.2 and reinterprets "CI gate" / "CI fails if" wording in §6.5, §11.5, §16.1, §17, §18.1
- **Invariants:** I-18

## Context

- Blueprint §18.2 asks for a protected main branch, small reviewed pull requests, mandatory CI and a CI matrix
  (web on three browser engines, Electron on macOS/Windows/Linux, Capacitor iOS and Android builds, backend
  tests with PostgreSQL and Stalwart). Several sections call checks "CI gates": bundle budget (§16.1),
  injection red-team suite (§11.5, §17), golden-corpus visual regression (§6.5), shell feature-code check
  (§18.1), Stalwart in CI (§17.1).
- The owner's standing rule for every project: hosted runner minutes are not used; CI must not delay merges;
  mobile and Apple builds are not CI work; emulator/device tests are not a merge gate.
- ToWhom's repository is public ([ADR-0017](0017-brand-towhom-and-public-repository.md)); a self-hosted runner
  that runs fork pull requests would execute untrusted code.

## Decision

Detail: [verification](../development/verification.md), [commands](../development/commands.md),
[conventions](../development/conventions.md).

- **No GitHub-hosted runners.** Every job uses the literal `runs-on: [self-hosted, linux, towhom-ci]` — no
  `${{ … }}` expression fallback, no hosted label anywhere (including matrices), no reusable workflow from
  another repository.
- **Triggers.** CI runs only on `workflow_dispatch` (plus `workflow_call`); no `pull_request`, `push` or
  `schedule`.
- **No mobile or Apple builds in CI** (Xcode, iOS, macOS, Android/Capacitor builds). Emulator/device tests
  are not a merge gate; they run during development when a change needs them.
- **Merge gate = local K2:** `verify:batch` + `verify:smoke`. Merges never wait for CI.
- **Reinterpretation of "CI gate".** Every "CI gate" / "CI fails if" in blueprint §6.5, §11.5, §16.1, §17 and
  §18.1 is implemented as a gate inside `verify:batch`, and runs identically in the manually dispatched CI.
- **Packaged surfaces.** Electron installers, Capacitor apps, store submission, signing and notarization are
  local / Mac-mini release tasks plus K4 manual verification (E20, G-09).
- **Review.** Happens as the phase-end review of the phase chain ([ADR-0016](0016-project-system.md)); one PR
  per chain, merged after green local K2.
- **Public repo safety.** Safe only because no PR trigger exists. Fork-PR approval settings and an Actions
  budget of $0 are owner manual tasks.

## Alternatives

- **Blueprint §18.2 as written** (mandatory PR CI with a hosted multi-OS matrix) — rejected by the owner's
  standing rule: hosted minutes, merge latency, and mobile/Apple builds that do not belong in CI.
- **Self-hosted runners with PR/push triggers** — rejected: adds waiting only, and on a public repository
  exposes the runner to fork code.
- **Emulator/device tests as a merge gate** — rejected by the owner's standing rule; real devices are K4.

## Consequences

- A clean-environment run happens only when someone dispatches CI; the local K2 must be complete and honest.
- Electron/Capacitor regressions on macOS, Windows, iOS and Android surface in release tasks and K4, not on
  every merge; the six-surface QA risk ([risks](../reference/risks.md)) leans on one codebase and one suite.
- `verify:batch` must stay within its time budget (~10 min target) or be parallelized.

## Enforcement

- `ci:guard` (`infra/scripts/ci_guard.py`): self-hosted + project label, no expression fallback, no hosted
  label, no foreign reusable workflow, no mobile/Apple build; runs in K1 when `.github/` changes and in K2.
- Self-test via `gates:test`; wired in `TODO.md` P0.
- Fork-PR approval and $0 Actions budget: owner manual tasks in `TODO.md`.
