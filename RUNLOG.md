# ToWhom run log

Append-only. One short row per task (summary ≤ 200 characters) and one row per phase; the "why" lives in the
commit message or the owning doc. A wrong row is corrected by a new row, never rewritten. Agents do not read
this file whole (`npm run next` gives the slice). When it passes 40 KB, `python3 infra/scripts/doc_budget.py --rotate-runlog`
keeps the newest ~30 KB and moves older rows to `docs/run-log/<YYYY-MM>.md`.

- **Verification** cell: layer + command + `PASS` / `FAIL` / `NOT RUN` + reason.
- **Handoff** cell: `Next: P<n>.<nn>` — exactly one task.

| UTC | Session/round | Task | Result | Summary | Verification | Artifacts | Risk/blocker | Handoff |
|---|---|---|---|---|---|---|---|---|
| 2026-12-03T15:50Z | setup | P0.01 | DONE | Blueprint v2.0 frozen byte-identical in docs/blueprint/ + SHA256SUMS; one-byte edit caught, restore passes | K1: blueprint:check PASS (violation exit 1 → restore exit 0) | docs/blueprint/* | — | Next: P0.02 |
| 2026-12-03T16:05Z | setup | P0.02 | DONE | 38 living docs from §0–§21 by 6 writer agents; matrix maps 91 sections, loss = 0; phrase scan found no unplaced content | K1: docs:check D1/D2/D5 PASS (removed §7.3 row + broken link caught) | docs/{product,architecture,api,security,self-hosting,benchmarks,quality,operations,reference}/* | — | Next: P0.03 |
| 2026-12-03T16:10Z | setup | P0.03 | DONE | ADR-0001…0019 (15 blueprint ADRs + project system, brand/public repo, CI, virtual boxes) + ADR index + ARCHITECTURE.md | K1: docs:check D3 PASS | docs/adr/*, ARCHITECTURE.md | 6 ADRs carry "pending G-xx: Not yet run" | Next: P0.04 |
| 2026-12-03T16:12Z | setup | P0.04 | DONE | AGENTS.md 78 lines/8.2 KB (18 invariants, 9 critical paths), CLAUDE.md 5 lines, 9 path rules ≤51 lines; +60 lines on AGENTS.md caught | K1: doc_budget PASS (violation exit 5), docs:check D6 PASS | AGENTS.md, CLAUDE.md, .claude/rules/* | — | Next: P0.05 |
| 2026-12-03T16:18Z | setup | P0.05 | DONE | Gates wired: docs:check D0–D6, blueprint:check, invariants:check (7 INV rules), ci:guard, verify:task/batch/smoke; 78 planted violations in tests + 7 live probes all caught | K1: gates:test PASS; live probes: .dart, onnxruntime-web dep, ubuntu-latest, forbidden term → non-zero | infra/scripts/*, package.json, .github/workflows/ci.yml | ci.yml NOT RUN: no runner/remote yet (M01) | Next: P0.06 |
| 2026-12-03T16:22Z | setup | P0.06 | DONE | TODO.md: 20 phases, 185 tasks (157 agent-doable, 28 manual-blocked), 22 manual tasks, 7 MV rows; 50.7 KB | K2: verify:batch PASS (5 gates PASS, 7 component steps SKIP: no backend/client yet) · verify:smoke SKIP (no runnable app, wired in P4) | TODO.md, RUNLOG.md | smoke is a SKIP, not a PASS, until P4.05 | Next: P1.01 |
| 2026-12-03T17:24Z | setup | P0.09 | DONE | Owner decision: AGPL-3.0-only, © BUBIAPPS; LICENSE = AGPL v3 text, NOTICE, SPDX headers, INV-TERMS replaced by INV-LICENSE (L1–L4), 17 docs + ADR-0014/0017 reworded to open source | K2: verify:batch PASS · live probe: stale wording in README caught by INV-LICENSE L4 · smoke SKIP (no app) | LICENSE, NOTICE, infra/scripts/invariants_check.py, docs/adr/0014-* | CLA decision open (M04); dependency policy unchanged | Next: P1.01 |
| 2026-12-03T17:25Z | setup | P0.08 | PARTIAL | Repo published: github.com/mahirozdin/towhom public, license detected AGPL-3.0, 20 topics, private vulnerability reporting on, fork-PR approval = all external contributors | gh api: visibility PUBLIC, license AGPL-3.0, workflows [ci] · CI NOT RUN: no runner yet (M01) | — | Owner-only settings left in M02 (Actions budget, CodeQL/Copilot, branch protection) | Next: P1.01 |
