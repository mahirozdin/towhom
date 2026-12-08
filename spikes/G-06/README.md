# G-06 spike: decision-model benchmark corpus and evaluator

> Last updated: 2026-12-08 — P2.07
> Source: [ADR-0008](../../docs/adr/0008-decision-model.md), [decision engine](../../docs/architecture/decision-engine.md#training-and-evaluation-plan), blueprint §10.6 · Owner of: the G-06 spike code layout, how to run it and how to feed it predictions (results: [G-06 decision model benchmark](../../docs/benchmarks/g06-decision-model.md); corpus facts: [DATASHEET.md](DATASHEET.md))

Throwaway feasibility code (not the backend decision engine). P2.05 builds the synthetic English + Turkish
benchmark corpus, its leak-free splits with a locked hold-out, and the blueprint §10.6 evaluator. P2.06 adds the
license/provenance audit of the blueprint §10.2 candidates and scores the eligible ones zero-shot on the test
split through the same evaluator (committed predictions under [results/](results/)). P2.07 compares serving
runtimes for the two GLiNER2.5 candidates: ONNX Runtime FP32/INT8 in-process against a `gliner2` HTTP sidecar
(parity, latency, cold start, RSS, cost; records `results/<candidate>/serving.json`).

## Layout

| Path | What |
|---|---|
| [g06/taxonomy.py](g06/taxonomy.py) | Taxonomy v1 task set and value sets, §10.6 strata, gold-record validation |
| [g06/templates.py](g06/templates.py) | Hand-written synthetic templates with gold labels (EN, TR, eight sample languages) |
| [g06/generate.py](g06/generate.py) | Seeded generator: content × form strata, sender pools, threads, campaigns |
| [g06/splits.py](g06/splits.py) | Union-find grouping, time-ordered stratified split, leak check, lock, hold-out guard |
| [g06/metrics.py](g06/metrics.py) · [g06/evaluate.py](g06/evaluate.py) | §10.6 metrics, per-language cohorts, [TARGET] comparison, oracle/prior reference predictors |
| [g06/candidates.py](g06/candidates.py) | P2.06 license/provenance audit of the §10.2 candidates: pinned revision, weight SHA-256, licenses, data flags, I-05 verdict |
| [g06/state.py](g06/state.py) · [g06/questions.py](g06/questions.py) | Serialized state (§10.3) and the one neutral taxonomy v1 question set every candidate gets |
| [g06/fetch.py](g06/fetch.py) · [g06/bakeoff.py](g06/bakeoff.py) · [g06/report.py](g06/report.py) | Pinned download + SHA-256 check, runtime adapters (gliner2, laya classic, jevk5), docs tables |
| [g06/serving.py](g06/serving.py) | P2.07 serving benchmark: ONNX export + INT8 quantization, per-runtime worker processes, sidecar, parity, docs table |
| [results/](results/) | Committed zero-shot predictions and run records per candidate (test split only) |
| [corpus.lock.json](corpus.lock.json) | SHA-256 and size of every split (the hold-out pin) |
| [tests/](tests/test_evaluate.py) | pytest suite: metrics, corpus, splits, evaluator, datasheet drift, audit rules, bake-off results and docs drift |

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
scripts/bakeoff.sh [candidate ...]                     # P2.06 zero-shot bake-off (manual; ~5.5 GB download, CPU)
scripts/serving.sh [candidate ...]                     # P2.07 serving benchmark (manual; ~1.5 h CPU, ~4.4 GB .onnx/)
```

The bake-off runs in its own gitignored `.venv-bakeoff` (torch CPU, `gliner2`, `laya`, `jevk5`, pinned in
[requirements-bakeoff.txt](requirements-bakeoff.txt), all Apache-2.0/BSD) and downloads each candidate at its
pinned revision into the gitignored `.hf-cache/`, refusing a weight file whose SHA-256 differs from
[g06/candidates.py](g06/candidates.py). K1 does not run models: it checks the committed predictions, the audit
rules and that the docs tables regenerate from those predictions. The serving benchmark adds the pinned ONNX
packages ([requirements-serving.txt](requirements-serving.txt), MIT/Apache-2.0) to the same venv and writes its
exports to the gitignored `.onnx/`; K1 checks the committed serving records, parity bars and the docs table.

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
