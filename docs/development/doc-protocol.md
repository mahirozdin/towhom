# Documentation protocol

> Last updated: 2026-12-03 — P0.09
> Source: project system ([ADR-0016](../adr/0016-project-system.md)), blueprint §0.2, §15.1, §18.1, §18.4 · Owner of: which files must change in the same commit as each kind of change

A task is not done until the documents that describe what it changed are updated **in the same commit**
([Definition of Done](conventions.md#feature-definition-of-done)). Find your change type below; update every
file in its row. `npm run docs:check` is part of K1 for any Markdown change.

## Change type → files to update

| Change | Update in the same commit |
|---|---|
| New or changed REST endpoint, scope or error code | `contracts/openapi.yaml` first → regenerate the TypeScript and Rust clients (never hand-edit generated code, I-16) → [api/rest.md](../api/rest.md) |
| New or changed MCP tool | `contracts/mcp/` → [api/mcp.md](../api/mcp.md) (side effects, JSON Schema, output limits, failure modes, approval behavior) |
| New or changed webhook / event type | `contracts/event-schemas/` (bump `schema_version`) → [api/webhooks.md](../api/webhooks.md) |
| Database migration or new table/column | `backend/migrations/` → [architecture/data-model.md](../architecture/data-model.md); re-check the tenancy rules (`organization_id`, RLS, no body column — [tenancy rule](../../.claude/rules/tenancy.md)) |
| Provider preset, capability or auth method | [architecture/providers.md](../architecture/providers.md); [ADR-0009](../adr/0009-provider-presets-and-auth.md) if a decision changes |
| Sync or send state machine, cursor or conflict rule | [architecture/sync.md](../architecture/sync.md) |
| Taxonomy, task set, model version or threshold | [architecture/decision-engine.md](../architecture/decision-engine.md) + `models/registry/` entry; [ADR-0008](../adr/0008-decision-model.md) if selection or constraints change |
| AI feature, context representation or prompt policy | [architecture/ai-gateway.md](../architecture/ai-gateway.md) |
| Automation policy or guardrail | [architecture/automation.md](../architecture/automation.md) |
| Screen or acceptance criterion (UX-xx) | [product/ux.md](../product/ux.md) |
| Plan, entitlement or price | [product/commercial-model.md](../product/commercial-model.md) + [reference/open-items.md](../reference/open-items.md) (status of the `[TBD]`/`[PROPOSED]` item) |
| New threat or control | [security/threat-model.md](../security/threat-model.md) |
| Retention, deletion or consent | [security/privacy-compliance.md](../security/privacy-compliance.md) + [architecture/data-model.md](../architecture/data-model.md) |
| Self-host config, environment variable or compose service | [self-hosting/deployment.md](../self-hosting/deployment.md) + `.env.example` — both directions: every variable documented, every documented variable present |
| New dependency (code, model weights or dataset) | License/size/security review note in the PR or task row (permissive or weak-copyleft only; no GPL/AGPL/SSPL — [dependency policy](../self-hosting/licensing.md#dependency-policy)) + `NOTICE` attribution |
| New npm script | `package.json` ↔ [development/commands.md](commands.md) (checked both ways by `docs:check` D4) |
| New gate or invariant check | [development/verification.md](verification.md) gate table; new invariant row in [AGENTS.md](../../AGENTS.md) if it is a new invariant |
| New invariant or architectural deviation from the blueprint | New ADR in `docs/adr/` + [adr/README.md](../adr/README.md) + ADR index in [ARCHITECTURE.md](../../ARCHITECTURE.md) (`docs:check` D3) |
| Benchmark result | [benchmarks/](../benchmarks/performance-budget.md) with device, OS, build, corpus, cache state and command — a measurement, never a marketing claim |
| User-facing string | English **and** Turkish locale files (I-14); no hard-coded UI strings |
| Owner decision | [reference/decisions.md](../reference/decisions.md) + close the row in [reference/open-items.md](../reference/open-items.md); an ADR if it changes architecture |
| Manual or external dependency (account, console, payment, legal, store) | [TODO.md](../../TODO.md) manual table (`M<nn>` row) + `⏸M<nn>` on the blocked tasks |
| Real-device, store or visual check | [TODO.md](../../TODO.md) manual verification queue (`MV-<nn>` row) |
| New critical path | `.claude/rules/<area>.md` (with `paths:` frontmatter, under 60 lines) + the critical-path table in [AGENTS.md](../../AGENTS.md) (`docs:check` D6) |

## Rules

- **Header on every edit.** Every living doc carries `> Last updated: YYYY-MM-DD — <task ID>` within its first
  lines; update it whenever you change the file (`docs:check` D5).
- **One fact, one place.** If another file owns a fact, link to it instead of repeating it. The owner of each
  topic is named in its header (`Owner of:`) and in the [documentation map](../README.md).
- **Point to code, do not copy it.** Docs describe decisions, contracts and flows and link to the source;
  copied code in a doc is the fastest drift source. Contract drafts (schemas, examples) stay until code owns them.
- **No invention.** No benchmark, price or provider policy is presented as measured or verified; keep
  `[TARGET]`, `~` and `TBD` until evidence exists. License wording follows [licensing](../self-hosting/licensing.md#license) (open source, AGPL-3.0-only).
- **Never edit the frozen blueprint** (I-17); a deviation is an ADR.
- **Drift twice → automate.** The first time a document drifts from its source it is fixed by hand; the second
  time the same drift repeats, it becomes a check in `infra/scripts/docs_check.py` (with a test).
