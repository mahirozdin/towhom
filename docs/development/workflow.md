# Phase workflow

> Last updated: 2026-12-22 — P17.26, P0.02
> Source: project system ([ADR-0016](../adr/0016-project-system.md)) · Owner of: how ToWhom work is executed — entry points, the phase chain, one phase, review, fix loop, decision layer, product decisions

ToWhom is built by owner-started phase workflows, not an autonomous loop. `/isler` and `/faz` are the owner's
**global commands**; this project stores no workflow script and no model names (model and effort choice belong to
the owner's command). Verification layers K1–K4: [verification.md](verification.md).

## Entry points

| Command | What it does |
|---|---|
| `/isler` | Read-only: prints the chain plan — every phase an agent can do, in dependency waves; manual items with the number of tasks each one unblocks; a running chain if there is one. Suggests `/faz zincir`. |
| `/faz zincir` | Runs every agent-doable phase in dependency order in one checkout, with phase-end test + review + fix loop (+ decision layer), and ends with **one PR**. |
| `/faz P4 P5` | Same flow for the named phases plus any missing agent-doable prerequisites (added automatically). |
| `/faz P5.03` | Only that task. |

Plan source: the project's own `npm run next -- --list --json`. Tasks waiting on a manual item (`⏸M`) never
enter the chain; `/isler` lists those manual items instead.

## The chain

- **Order:** phase dependencies and task dependencies (`⛓`) together, in waves; a cycle is left out and reported.
- **Single checkout, single writer, in sequence**, no return to the owner between phases; one branch, ending in
  **one PR** (phase results, Known issues, park branches, open decisions, test/review summary), then merge.
- **Failure isolation:** a failed task or a parked phase does not stop the chain; its dependents (phases, `⛓`
  tasks) are skipped, independent ones continue. Only a K2 still red after isolation or revert stops the chain.
- **Park:** on a hard stop the current HEAD is pushed to `park/<chain>-<phase>`; the phase's commits (or only the
  one task's, if the problem clearly belongs to it) are reverted with `git revert`; the tasks are reopened in
  `TODO.md` with a park note; K2 runs again.
- **State:** `.faz/` (git-excluded via `.git/info/exclude`) holds plan, finished tasks, phase results and
  questions; one live chain per repository (lock). Canonical state is always `TODO.md` + `RUNLOG.md` + git.
  On resume, finished tasks are skipped; a phase with all tasks done gets only its phase end.

## One phase

1. **Implementation — one fresh agent per task, in sequence.** The agent receives only the task slice (task +
   the phase's acceptance/verification block), the doc/ADR it points to, and a short summary of earlier tasks
   (commit SHA + 1–2 sentences) — never all of `TODO.md` or `RUNLOG.md`. Per task: test first → **K1**
   (`npm run verify:task -- <path>` + on a critical path the extra gate in `.claude/rules/<area>.md`) →
   [doc protocol](doc-protocol.md) → checkbox + `RUNLOG.md` row → local commit.
2. **Per-task mini check** of *only that task's diff* against its acceptance criterion + the invariants: "is
   anything violated, with evidence?" No style advice. Fixed at once; what survives becomes a phase-end finding.
3. **Phase end — once:**
   - **Test agent** (runs commands only, fixes nothing): `npm run verify:batch -- --since <phase base>` (K2) + `npm run verify:smoke -- --since <phase base>`
     (really starts the app or service and drives the acceptance flows; no mobile emulator at phase end — the
     mobile gate is the fast local checks). A failing test is re-run once; one that passes the second time is
     reported as flaky, not red. Long-lived servers go through the machine's resource manager.
   - **Review** (fresh context, preferably a different model family) of the phase diff against the acceptance
     criteria + invariants: "is a criterion or invariant violated?" — not "what could be better?".
4. **Fix loop and decision layer** (below).
5. Next phase. At chain end: tasks from decisions answered meanwhile (same flow), final K2, `TODO.md` status
   summary + `RUNLOG.md` phase rows, then the git flow (branch → one PR → merge).

## Finding schema and fix loop

Every review finding carries these fields (schema-enforced):

```json
{"id": "P9-R0-1", "severity": "blocker|major|minor", "in_scope": true,
 "kind": "regression|fix_incomplete|preexisting|new_scope",
 "file": "path", "line": 42, "title": "…", "scenario": "failing scenario / command output"}
```

- **Only** in-scope `blocker`/`major` findings and a red K2 keep the loop going. `minor`, `preexisting` and
  `new_scope` become reasoned `TODO.md` tasks in the matching phase (source: "<phase> phase review").
- Each round records its start SHA. The fixer confirms the finding (or writes why it is a false positive), writes
  the test that catches it, fixes, commits. Fix-round reviews see **only the fix diff** and whether earlier
  findings closed; a closed finding is never reopened; new findings are marked by `kind`.
- **Round limit:** no open blocker/major · **or** two rounds in a row without progress · **or** round 2 finished.
  Anything still open goes to the decision layer — not to the owner.

## Decision layer (after the round limit)

1. **Referee** (fresh context, fixes nothing): tries to reproduce the finding with a failing test, re-rates scope
   (`git blame`) and severity against the rubric, writes a root-cause hypothesis → `confirmed` ·
   `not_reproduced` · `out_of_scope` · `preexisting`. Out of scope / preexisting → `TODO.md` task; a soft finding
   that cannot be reproduced is rejected with a reason in the `RUNLOG.md` phase row; a hard one still goes to fixing.
2. **Root-cause fixer** (fresh context): sees earlier attempts, changes the approach, fixes the class of bug rather
   than the symptom, uses the referee's tests.
3. **Targeted verification:** K2 + a review of only these findings; a new finding counts only if it is in the
   fix diff and hard.

| Rubric | Scope |
|---|---|
| **Hard** | Security hole with a concrete exploit path · data loss/corruption or privacy leak (an I-06/I-10 breach is always hard) · irreversible migration or destructive operation · red K2 · breaking previously working behavior |
| **Soft** | Everything else: edge case of a new feature, performance target, UX detail, missing part that breaks nothing existing |

| Outcome | Automatic decision |
|---|---|
| Closed | Phase `ok`, chain continues |
| Only soft findings open | Each becomes a `TODO.md` task titled "Bilinen sorun: …" with evidence (file:line + scenario) and a PR **Known issues** entry; phase `known_issues`, chain continues |
| Hard finding open or red K2 | Phase is **parked** (see the chain); dependent phases are skipped, independent ones continue |

If the referee returns nothing, open findings count as confirmed and blocker/K2 findings as hard. With K2 green,
known issues and parked phases do not block the merge.

## Product decisions

When a task needs a product decision that the blueprint, an ADR or a doc does not answer, the agent does not
guess: it records the question with options and a recommendation under a unique code (`KR<n>`). Only that task
and its `⛓` dependents wait; **the chain never stops**. Answers given before the chain ends are implemented with
the same flow. If the owner says "merge now, decide later", the question becomes a decision row in the `TODO.md`
manual table and the task waits with `⏸M`. Technical choices (library, internal structure) are not product
decisions: the agent picks a reasonable option and continues.

## Agent rules

- Agents are short-lived: implementer + check per task; test runner + review (+ fix rounds) per phase; decision
  layer only at the round limit. A large phase still gets one review. Read-only agents may run in parallel;
  writing agents run one at a time. Project documents never name a model.
- Results are schema'd and short (≈1–2k tokens): status, commit SHAs, verification `PASS` / `FAIL` /
  `NOT RUN` + reason. No raw logs, full diffs or long narratives.

## CI

CI is manual (`workflow_dispatch` only, self-hosted runner, [ADR-0018](../adr/0018-ci-self-hosted-manual-local-merge-gate.md));
the merge gate is local K2, and neither the chain nor the merge ever waits for CI.
