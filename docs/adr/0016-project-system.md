# ADR-0016: Project system: layered verification, phase workflow, root budget, docs layout

- **Status:** Accepted
- **Date:** 2026-12-03
- **Sources:** project setup (blueprint-system v3); deviates from blueprint §18.1 layout; related §0.2, §18.2, §18.4, §19.2; owner decision D-25
- **Invariants:** I-17, I-18

## Context

- The frozen blueprint is one 1448-line English Markdown file (D-25). Agents that load it, or a large root
  contract, on every session work slower and less reliably; context files are re-loaded for every workflow
  agent, and some agents truncate the root → working-directory chain silently.
- ToWhom is built mostly by short-lived coding agents. They need an unambiguous next task, a small binding
  core, and machine-enforced gates instead of prose rules.
- Blueprint §18.1 sketches `docs/BLUEPRINT.md` in an `email-client/` root, and §19.2 defines nine phases
  (P0–P8) that are too coarse for one review per phase and for reverting a whole phase.

## Decision

This repository is run with **blueprint-system v3**. Detail: [workflow](../development/workflow.md),
[verification](../development/verification.md), [commands](../development/commands.md),
[doc protocol](../development/doc-protocol.md).

- **Small root contract.** `AGENTS.md` ≤120 lines / ≤10 KB holds only rules that apply to every task and
  cannot be derived from code (product sentence, reading order, invariants as one line + ADR, commands,
  critical paths → rule file, non-enforceable prohibitions, source priority, DoD). `CLAUDE.md` ≤20 lines
  imports it. `ARCHITECTURE.md` is not auto-loaded.
- **Path-scoped rules** in `.claude/rules/*.md` (≤60 lines, `paths:` frontmatter) per critical path.
- **Topic docs** under `docs/` (one file = one topic, one fact in one place); ADRs in `docs/adr/`.
- **`TODO.md`** with phases and atomic tasks (one session, one acceptance proof). `infra/scripts/next_task.py`
  (`npm run next`) selects the next task and prints its slice; agents read slices, never the whole file.
- **`RUNLOG.md`** is append-only; old lines rotate to `docs/run-log/`.
- **Size budgets** enforced by `infra/scripts/doc_budget.py` inside `docs:check`.
- **Layered verification.** K1 per task (`verify:task`, narrowest test; docs → `docs:check`); K2 at phase end
  = merge gate (`verify:batch` + `verify:smoke`); K3 manual self-hosted CI
  ([ADR-0018](0018-ci-self-hosted-manual-local-merge-gate.md)); K4 human queue in `TODO.md`.
- **Execution by phase chains** (`/isler` plan, `/faz zincir`): a fresh agent per task, one test + review per
  phase, at most two fix rounds for in-scope blocker/major findings, then a decision layer (closed → continue;
  soft → "known issue" task; hard → phase reverted and parked). No autonomous loop. The project writes no model
  names and no workflow scripts.

**Recorded deviations from blueprint §18.1 / §19.2:**

- The frozen blueprint lives at `docs/blueprint/email-client-blueprint-v2.0.md` (not `docs/BLUEPRINT.md`)
  and is guarded by a sha256 gate (I-17); any deviation from it is an ADR.
- The repository root is `towhom/`, not `email-client/` ([ADR-0017](0017-brand-towhom-and-public-repository.md)).
- `TODO.md` phases P0–P19 are a finer split of the blueprint phases P0–P8 (mapping in
  [implementation plan](../reference/implementation-plan.md)), because one review per phase and whole-phase
  revert ("park") require small phases. Living docs never cite a bare blueprint phase number.
- `TODO.md` structural keywords are Turkish because the owner's task tooling parses them; all content is English.

## Alternatives

- **Autonomous loop** (one prompt repeated until done) — rejected: multi-step review and fixing do not fit a
  loop, and long-lived agents dominate cost.
- **One big `AGENTS.md`** carrying the blueprint's rules — rejected: re-loaded on every agent, slows agents
  and is silently truncated.
- **TODO phase = blueprint phase** — rejected: a blueprint phase is too large for one review and one revert.

## Consequences

- Every blueprint section must be traceable to a living doc ([blueprint map](../reference/blueprint-map.md)),
  and the map must stay complete.
- Two phase numberings exist; the mapping table is mandatory reading when citing phases.
- Gates must be proven once with a deliberate violation; a gate that never fails is not a gate.

## Enforcement

- `docs:check`: broken links, blueprint map completeness, ADR files ↔ [ADR index](README.md) ↔
  `ARCHITECTURE.md` table, command blocks ↔ `package.json`, and `doc_budget.py` (root budgets).
- `blueprint:check` (sha256 of the frozen blueprint, I-17).
- `next` and its tests (`infra/scripts/test_next_task.py`); `gates:test` runs every gate's self-test.
- `ci:guard` for I-18 ([ADR-0018](0018-ci-self-hosted-manual-local-merge-gate.md)).
- All wired in `TODO.md` P0.
