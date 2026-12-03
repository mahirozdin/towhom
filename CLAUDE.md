@AGENTS.md

<!-- Claude-specific notes only. Do not repeat rules from AGENTS.md here: duplicated rules drift. -->
- Session start `/isler`, execution `/faz zincir`. Root files are size-budgeted: if `npm run docs:check` (doc_budget) is red, move detail to `docs/` or `.claude/rules/` instead of trimming rules.
- `.claude/rules/*.md` load automatically when a matching path is read or written; other agents open them from the critical-path table.
