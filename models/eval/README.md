# Model evaluation records

> Last updated: 2026-12-12 — P9.11 · Rule: [decision engine](../../.claude/rules/decision-engine.md) · Doc: [regression gate](../../docs/architecture/decision-engine.md#regression-gate)

| File | Content |
|---|---|
| `gate.json` | Schema `towhom.model-gate/1`: the preprocessing probe set (paths under `backend/crates/decision-engine/tests/`), the pinned preprocessing fingerprint, and the locked hold-out pin (`id`, `sha256`, `messages`; `null` until a model is selected) |
| `records/<model_version>.json` | Schema `towhom.model-eval/1` ([`EvalRecord`](../../backend/crates/decision-engine/src/regression.rs)): one hold-out evaluation per model — aggregates only, never message text |

A preprocessing change moves the fingerprint and fails `cargo test -p decision-engine --test regression_gate`.
Fix by re-running the hold-out evaluation of the selected model, committing its record and moving the pin in the
same commit. A new model needs its own record with `previous_model_version` set; the gate compares it with that
record on the same hold-out and blocks when that record is missing, invalid or of another model. A regression is never accepted by editing a record: change the model or write an ADR.

Current state: no model is selected (ADR-0008, G-06 verdict pending M15), so `holdout` is `null` and there are no
records yet.
