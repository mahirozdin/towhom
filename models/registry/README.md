# Model registry

> Last updated: 2026-12-09 — P9.02 · Rule: [decision engine](../../.claude/rules/decision-engine.md) · ADR: [0008](../../docs/adr/0008-decision-model.md)

One directory per decision-model artifact, named by its `id`. Git holds the pins and records only; weights are
never committed (test `backend/crates/decision-engine/tests/artifact.rs`).

| File | Content |
|---|---|
| `manifest.json` | Schema `towhom-model-artifact/1`: `id`, `model_version` (`<id>@<≥12 hex of revision>`), `status` (`interim_candidate` / `selected`), source repository + full 40-hex revision, license SPDX + record, card, datasheet, tokenizer, and `files[]` with `path`, `role` (`weights`, `tokenizer`, `tokenizer_config`, `config`), exact `size` and SHA-256 |
| `MODEL_CARD.md` | Model card: source, architecture, tokenizer, intended use, our measurements vs publisher claims, limits |
| `LICENSE.md` | License record of the weights and their bases (permissive only, ADR-0014) |
| `DATASHEET.md` | Dataset datasheet: training data provenance and the evaluation corpus |

Checks: `tools/model-fetch` downloads the files at the pinned revision and deletes any file whose size or
SHA-256 differs (image build); `decision_engine::ModelArtifact::load` checks the records and every pinned
file again at load and refuses the artifact on any difference. Image: [models/image/Dockerfile](../image/Dockerfile).

| Entry | Status |
|---|---|
| [gliner25-multi-decide](gliner25-multi-decide/MODEL_CARD.md) | Interim candidate (not selected; G-06 verdict pending M15) |
