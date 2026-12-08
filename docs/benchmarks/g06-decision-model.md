# G-06 decision model: benchmark corpus, splits and evaluator

> Last updated: 2026-12-08 — P2.05
> Source: [ADR-0008](../adr/0008-decision-model.md) (pending evidence G-06), [decision engine — training and evaluation plan](../architecture/decision-engine.md#training-and-evaluation-plan), blueprint §10.6, TODO P2.05 · Owner of: the G-06 benchmark corpus as built, its split and hold-out policy, the evaluator's metric definitions and the sample-size limits of the synthetic set (bake-off results come in P2.06–P2.08)

**Question (G-06, P2.05 part):** is there a reproducible English + Turkish benchmark over the §10.6 strata, with
leak-free splits, a locked hold-out and tested §10.6 metrics, so the P2.06 bake-off can score candidates with
confidence intervals and sample sizes? **Answer: yes, synthetic-only.** No candidate model is scored here.

## Setup

- Spike: [spikes/G-06](../../spikes/G-06/README.md) — Python standard library (system Python 3.14.4 on the
  Ubuntu dev machine, 2026-12-08); pytest 8.4.2 in a spike-local venv. Command: `npm --prefix spikes/G-06 test`
  (= K1 `npm run verify:task -- spikes/G-06`): lock check → 41 pytest tests.
- Corpus `g06-corpus-1`, seed `20261208`, taxonomy v1; regenerated deterministically and checked against
  [corpus.lock.json](../../spikes/G-06/corpus.lock.json). Composition, collection, labelling and use limits:
  [datasheet](../../spikes/G-06/DATASHEET.md).

## Corpus and splits

| Split | Messages | EN | TR | Other languages |
|---|---:|---:|---:|---:|
| train | 589 | 288 | 301 | 0 |
| dev | 218 | 123 | 95 | 0 |
| test | 364 | 101 | 117 | 146 |
| holdout (locked) | 207 | 80 | 81 | 46 |
| **total** | 1,378 | 592 | 594 | 192 |

- English and Turkish: 12 content strata × 6 form strata, ≥ 16 messages per cell per language pair, every
  (language, content stratum) cell present in every split. Other languages (de, fr, es, ar, hi, zh, ja, ko):
  24 messages each over four strata, evaluation-only (test + hold-out).
- Groups (thread, sender, non-consumer domain, campaign, exact text) never cross splits; inside each cell the
  latest groups form the hold-out, so the split is also by time. A test injects a duplicate and a shared campaign
  and the leak check catches both. The hold-out opens only for the final report; a generator change fails the lock.

## Metrics (§10.6)

Implemented in [g06/metrics.py](../../spikes/G-06/g06/metrics.py) and [g06/evaluate.py](../../spikes/G-06/g06/evaluate.py),
overall and per language cohort, each tested against hand-computed values:

- Category (multi-label): per-label precision/recall/F1, micro-F1, macro-F1 (labels with no gold and no predicted
  positives are left out) with a seeded bootstrap 95 % interval.
- `sender_type`, `importance`, `urgency`: accuracy, macro-F1, confusion matrix. Binary tasks (`action_required`,
  `reply_expected`, …): precision/recall/F1, ECE (10 equal-width bins) and Brier.
- Important false-negative rate (gold important → predicted `not_important`), Important actionable recall,
  critical alert recall (gold `critical` → predicted `important`), routine promotion/newsletter exclusion
  precision and recall (predicted marketing and `not_important`), promotion contamination of Important, abstain
  coverage (`needs_review` = abstain) with selective accuracy, user override burden per 100 messages (a
  `needs_review` on gold-uncertain mail costs nothing), ECE/Brier of P(important) on gold-decided mail.
- Proportions carry a 95 % Wilson interval and their sample size; the [TARGET] comparison reports `met`,
  `not_met` or `insufficient_n` plus whether the whole interval clears the target.

## Observations

- **Reference predictors (evaluator sanity, not candidates):** the gold oracle scores 1.0 on every metric on test.
  A constant train-prior predictor marks nothing important (Important false-negative rate 1.0 on 147 gold-important
  test messages, category macro-F1 0.0) yet its importance ECE is 0.039 (EN, n = 101) and 0.041 (TR, n = 117) —
  under the ≤ 0.05 [TARGET]. ECE alone is no evidence; it is always reported next to recall.
- **Sample size limits:** per language the test split holds 20 critical and 5–7 routine-promotion messages. Even a
  perfect score cannot show the critical-recall [TARGET] (≥ 98 %) with 95 % confidence: the Wilson lower bound of
  n/n reaches 0.98 only at n ≥ 189 (0.95 at n ≥ 73). The synthetic set is for ranking candidates and finding
  failure modes; the release-gate numbers need the licensed set (P2.08) sized from these bounds.
- Synthetic templates are easier than real mail (two templates per stratum and language): bake-off scores on
  this corpus are upper bounds and are always labelled synthetic.

## Pending

- P2.06: license audit and zero-shot bake-off of the §10.2 candidates on this corpus (test split; hold-out once).
- P2.07: serving runtime latency/cost. P2.08 (pending M15): licensed two-annotator EN/TR set, adjudication, final verdict.
