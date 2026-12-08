# G-06 spike: decision-model benchmark corpus and evaluator

> Last updated: 2026-12-08 — P2.05
> Source: [ADR-0008](../../docs/adr/0008-decision-model.md), [decision engine](../../docs/architecture/decision-engine.md#training-and-evaluation-plan), blueprint §10.6 · Owner of: the G-06 spike code layout, how to run it and how to feed it predictions (results: [G-06 decision model benchmark](../../docs/benchmarks/g06-decision-model.md); corpus facts: [DATASHEET.md](DATASHEET.md))

Throwaway feasibility code (not the backend decision engine). P2.05 builds the synthetic English + Turkish
benchmark corpus, its leak-free splits with a locked hold-out, and the blueprint §10.6 evaluator. No model runs
here; P2.06 scores the candidates through the same evaluator.

## Layout

| Path | What |
|---|---|
| [g06/taxonomy.py](g06/taxonomy.py) | Taxonomy v1 task set and value sets, §10.6 strata, gold-record validation |
| [g06/templates.py](g06/templates.py) | Hand-written synthetic templates with gold labels (EN, TR, eight sample languages) |
| [g06/generate.py](g06/generate.py) | Seeded generator: content × form strata, sender pools, threads, campaigns |
| [g06/splits.py](g06/splits.py) | Union-find grouping, time-ordered stratified split, leak check, lock, hold-out guard |
| [g06/metrics.py](g06/metrics.py) · [g06/evaluate.py](g06/evaluate.py) | §10.6 metrics, per-language cohorts, [TARGET] comparison, oracle/prior reference predictors |
| [corpus.lock.json](corpus.lock.json) | SHA-256 and size of every split (the hold-out pin) |
| [tests/](tests/test_evaluate.py) | pytest suite: metrics, corpus, splits, evaluator, datasheet drift |

Standard library only at runtime. pytest (dev only, pinned in [requirements-dev.txt](requirements-dev.txt), all
MIT/BSD/Apache-2.0) is installed by `scripts/test.sh` with uv into a spike-local `.venv` (gitignored) on the
system Python.

## Run

```bash
npm --prefix spikes/G-06 test                         # = K1 target spikes/G-06: lock check → pytest
cd spikes/G-06
.venv/bin/python -m g06 lock                           # corpus == corpus.lock.json?
.venv/bin/python -m g06 stats                          # datasheet composition tables
.venv/bin/python -m g06 export --out <dir>             # train/dev/test JSONL (the hold-out is never exported)
.venv/bin/python -m g06 baseline prior --split test    # reference predictor through the evaluator
.venv/bin/python -m g06 evaluate --split test --pred <predictions.jsonl>
```

The blueprint verification line `python3 -m pytest spikes/G-06` works from the repository root whenever pytest
is importable by that interpreter (`spikes/G-06/.venv/bin/python -m pytest spikes/G-06` always does).

## Predictions format

One JSON object per message id (every id of the split, no extras), scores in [0, 1]:
`{"id", "category": {label: score}, "sender_type": {label: score}, "importance": {label: score},
"urgency": {label: score}, "action_required": score, "reply_expected": score, "deadline_present": score,
"marketing": score, "transactional": score, "security_event": score, "phishing_suspected": score}`.
Category and binary decisions use score ≥ 0.5; single-label tasks take the arg-max (ties → first label in
taxonomy order). An `importance` arg-max of `needs_review` is an abstention.

## Rules

- Synthetic data only (I-15): no real or public mail enters this spike; reserved `.example` / `.test` domains.
- The hold-out is read only with `--final-report` (purpose `final_report`), never for training or tuning.
- Changing a template, the generator or the taxonomy changes the lock: bump `GENERATOR_VERSION` when the meaning
  changes, re-pin with `python3 -m g06 lock --write`, regenerate the datasheet tables, and say why in the RUNLOG row.
