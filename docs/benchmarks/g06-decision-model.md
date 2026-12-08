# G-06 decision model: benchmark, license audit and zero-shot bake-off

> Last updated: 2026-12-08 — P2.06
> Source: [ADR-0008](../adr/0008-decision-model.md) (pending evidence G-06), [decision engine — training and evaluation plan](../architecture/decision-engine.md#training-and-evaluation-plan), blueprint §10.2, §10.6, TODO P2.05–P2.06 · Owner of: the G-06 benchmark corpus as built, its split and hold-out policy, the evaluator's metric definitions, the sample-size limits of the synthetic set, the license/provenance audit of the §10.2 candidates and their zero-shot results (serving runtime: P2.07; licensed set and final verdict: P2.08)

**Question (G-06, P2.05 part):** is there a reproducible English + Turkish benchmark over the §10.6 strata, with
leak-free splits, a locked hold-out and tested §10.6 metrics, so the P2.06 bake-off can score candidates with
confidence intervals and sample sizes? **Answer: yes, synthetic-only.** No candidate model is scored here.

## Setup

- Bake-off (P2.06): `spikes/G-06/scripts/bakeoff.sh` — a separate gitignored venv (torch 2.15.0 CPU, gliner2,
  laya, jevk5; [requirements-bakeoff.txt](../../spikes/G-06/requirements-bakeoff.txt)), weights downloaded at the
  pinned revision and refused on a SHA-256 mismatch. K1 does not run models; it checks the committed predictions.
- Spike: [spikes/G-06](../../spikes/G-06/README.md) — Python standard library (system Python 3.14.4 on the
  Ubuntu dev machine, 2026-12-08); pytest 8.4.2 in a spike-local venv. Command: `npm --prefix spikes/G-06 test`
  (= K1 `npm run verify:task -- spikes/G-06`): lock check → pytest (corpus, evaluator, audit, bake-off results).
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

## License and provenance audit (P2.06)

Data: [g06/candidates.py](../../spikes/G-06/g06/candidates.py) (checked by tests: every §10.2 row covered, every
license permissive, revision and weight SHA-256 pinned, undisclosed provenance flagged, no LLM scored). Facts are
from each Hugging Face card and repository at the pinned revision, read 2026-12-08; card benchmark numbers are the
publisher's claims, not ours. Policy: ADR-0008 (open weights, redistribution compatible with AGPL-3.0-only,
documented provenance), ADR-0014 (permissive only), I-05 (one small decision model, no LLM).

| §10.2 row | Candidate @ revision | Weights / base license | Params, languages | Training data | Audit verdict | Bake-off |
|---|---|---|---|---|---|---|
| GLiNER2.5-multi-Decide | `fastino/GLiNER2.5-multi-Decide` @ `36e46e4c94b7` | Apache-2.0 (card) / gliner2.5-multi-v1 Apache-2.0, mDeBERTa-v3 MIT | 287M, "multilingual" (no per-language list, no Turkish result) | not published | eligible; flag: provenance undisclosed | zero-shot |
| GLiNER2.5-Decide | `fastino/GLiNER2.5-Decide` @ `9d1bfb848cd1` | Apache-2.0 (card) / gliner2-large-v1 Apache-2.0, DeBERTa-v3-large MIT | 340M, English only | not published | eligible; flags: provenance undisclosed, English only | zero-shot |
| Laya / Jev-style | `convaiinnovations/laya-multilingual` @ `d271d5625fc0` | Apache-2.0 (card, package) / mmBERT-base MIT | 322M, 51 languages incl. Turkish | not published (objective RLCD described, data not) | eligible (classic encoder only: laya 0.5's default engine reads with a frozen LLM and is excluded); flags: provenance undisclosed, ships uncalibrated | zero-shot |
| Laya / Jev-style | `convaiinnovations/laya` @ `ed6524f5ce89` | Apache-2.0 / ModernBERT-large Apache-2.0 | 421M, English only | not published | eligible; flags as above, English only | not run (English-only sibling; ~4 h CPU on the shared machine; P2.08 re-run) |
| Laya / Jev-style | `alibiserikbay/JevK5-Lite` @ `315ee211f828` | Apache-2.0 (card, NOTICE) / DeBERTa-v3-large MIT | 437M, English only, preview | published: 189k public train-split rows + 20.8k GPT-6 Luna synthetic documents | eligible with flags: share-alike training sets (CC BY-SA 3.0/4.0, CDLA-Sharing 1.0) and OpenAI-terms synthetic data need a legal read before shipping weights | zero-shot |
| Laya / Jev-style | `alibiserikbay/JevK5` @ `c4f7fdb3aeab` (and -2B, -9B) | Apache-2.0 / Qwen3.5-4B Apache-2.0 | 4B decoder LLM | published (teacher data from Qwen3.6-27B, GPT-6 Luna) | **excluded**: a decoder LLM read out as option probabilities is an LLM in the classification path (I-05, §10.1) | not run |
| Own fine-tune | `jhu-clsp/mmBERT-base` @ `c5955035435e` | MIT | 307M, 1,800+ languages incl. Turkish | published pre-training mixture (arXiv:2509.06888) | eligible; best-documented provenance of the set | not run (no zero-shot head; fine-tune dry run is P2.08, pending M15) |

Runtimes (spike only, never shipped): `gliner2` 2.2.0, `laya` 0.5.13 (+ `vegaml` 0.20.8 installed, unused),
`jevk5` 0.3.3, `transformers` 5.27.0 — all Apache-2.0; `torch` 2.15.0 CPU (BSD-3-Clause). `gliner2` also ships a
hosted-API client; the bake-off loads weights locally only (no request leaves the machine during scoring).

## Zero-shot bake-off (P2.06)

**Question (G-06, P2.06 part):** which §10.2 candidates may we use, and how well do they decide taxonomy v1
zero-shot on English and Turkish? **Answer: no candidate is close to a [TARGET] zero-shot; the fine-tune path
(blueprint fallback) is needed.** Best zero-shot: JevK5-Lite (English-only, license flags) with category macro-F1
0.66 EN / 0.38 TR and critical recall 0.80 / 0.75 (n = 20 each). The two multilingual decision models score below
the train-prior reference on the importance task. Synthetic test split only; no candidate is selected here.

Method:

- Split `test` (364 messages: 101 EN, 117 TR, 146 in eight other languages); the hold-out stays locked for the
  single final-report look in P2.08. Zero-shot, no tuning: dev was not used, thresholds stay at the evaluator's
  fixed 0.5 / arg-max.
- Input: the §10.3 serialized state ([g06/state.py](../../spikes/G-06/g06/state.py): header facts, a fixed
  "unknown" user context, subject, cleaned body with head + tail truncation at 1,600 characters). Questions: one
  neutral set `g06-questions-1` ([g06/questions.py](../../spikes/G-06/g06/questions.py)), the same label names,
  descriptions and prompts for every model, written before any run. Runtime renderings differ only where the API
  forces it: gliner2 takes the set as one multi-head schema; laya has no multi-label type, so the category question
  becomes eleven yes/no questions; jevk5 takes label names and task names only (no descriptions).
- Scores are each runtime's per-label probabilities before its own decoding; `needs_review` as the importance
  arg-max is an abstention. Predictions and run records are committed under
  [results/](../../spikes/G-06/results/); a test regenerates the tables below from them.
- Timing is incidental (shared Ubuntu dev machine under other projects' load, CPU FP32, thread counts differ):
  not a latency result. P2.07 measures serving latency and cost.

<!-- bakeoff:start -->
| Candidate | Revision | Runtime | CPU threads | s / message (FP32, incidental) |
|---|---|---|---:|---:|
| gliner25-multi-decide | `36e46e4c94b7` | gliner2 2.2.0 | 20 | 3.13 |
| gliner25-decide | `9d1bfb848cd1` | gliner2 2.2.0 | 6 | 9.747 |
| laya-multilingual | `d271d5625fc0` | laya 0.5.13 | 20 | 9.518 |
| jevk5-lite | `315ee211f828` | jevk5 0.3.3 | 6 | 6.3 |

| Candidate | Cohort | n | Category macro-F1 [95 % CI] | Importance acc. | Important FN rate | Critical recall | Important actionable recall | Promo exclusion P / R | Importance ECE | Coverage | Override burden / 100 |
|---|---|---:|---|---|---|---|---|---|---:|---:|---:|
| train prior (reference) | en | 101 | 0.00 [0.00, 0.00] | 0.68 [0.59, 0.77] (n=101) | 1.00 [0.88, 1.00] (n=29) | 0.00 [0.00, 0.16] (n=20) | 0.00 [0.00, 0.12] (n=27) | – / 0.00 | 0.04 | 1.00 | 31.7 |
| train prior (reference) | tr | 117 | 0.00 [0.00, 0.00] | 0.56 [0.47, 0.64] (n=117) | 1.00 [0.91, 1.00] (n=39) | 0.00 [0.00, 0.16] (n=20) | 0.00 [0.00, 0.10] (n=33) | – / 0.00 | 0.04 | 1.00 | 44.4 |
| train prior (reference) | other | 146 | 0.00 [0.00, 0.00] | 0.46 [0.38, 0.54] (n=146) | 1.00 [0.95, 1.00] (n=79) | 0.00 [0.00, 0.09] (n=37) | 0.00 [0.00, 0.09] (n=37) | – / 0.00 | 0.21 | 1.00 | 54.1 |
| gliner25-multi-decide | en | 101 | 0.38 [0.30, 0.44] | 0.16 [0.10, 0.24] (n=101) | 0.00 [0.00, 0.12] (n=29) | 0.00 [0.00, 0.16] (n=20) | 0.00 [0.00, 0.12] (n=27) | – / 0.00 | 0.13 | 0.21 | 84.2 |
| gliner25-multi-decide | tr | 117 | 0.15 [0.06, 0.18] | 0.22 [0.16, 0.31] (n=117) | 0.00 [0.00, 0.09] (n=39) | 0.00 [0.00, 0.16] (n=20) | 0.00 [0.00, 0.10] (n=33) | – / 0.00 | 0.15 | 0.15 | 77.8 |
| gliner25-multi-decide | other | 146 | 0.00 [0.00, 0.00] | 0.03 [0.01, 0.08] (n=146) | 0.00 [0.00, 0.05] (n=79) | 0.00 [0.00, 0.09] (n=37) | 0.00 [0.00, 0.09] (n=37) | – / 0.00 | 0.22 | 0.05 | 96.6 |
| gliner25-decide | en | 101 | 0.49 [0.39, 0.56] | 0.49 [0.39, 0.58] (n=101) | 0.24 [0.12, 0.42] (n=29) | 0.05 [0.01, 0.24] (n=20) | 0.04 [0.01, 0.18] (n=27) | 1.00 / 0.43 | 0.13 | 0.64 | 51.5 |
| gliner25-decide | tr | 117 | 0.09 [0.02, 0.16] | 0.31 [0.23, 0.40] (n=117) | 0.33 [0.21, 0.49] (n=39) | 0.00 [0.00, 0.16] (n=20) | 0.00 [0.00, 0.10] (n=33) | 1.00 / 0.20 | 0.08 | 0.56 | 69.2 |
| gliner25-decide | other | 146 | 0.16 [0.12, 0.20] | 0.16 [0.11, 0.23] (n=146) | 0.53 [0.42, 0.64] (n=79) | 0.00 [0.00, 0.09] (n=37) | 0.00 [0.00, 0.09] (n=37) | – / 0.00 | 0.24 | 0.45 | 83.6 |
| laya-multilingual | en | 101 | 0.22 [0.19, 0.25] | 0.52 [0.43, 0.62] (n=101) | 1.00 [0.88, 1.00] (n=29) | 0.00 [0.00, 0.16] (n=20) | 0.00 [0.00, 0.12] (n=27) | 0.09 / 0.43 | 0.30 | 1.00 | 47.5 |
| laya-multilingual | tr | 117 | 0.18 [0.16, 0.19] | 0.50 [0.41, 0.59] (n=117) | 0.87 [0.73, 0.94] (n=39) | 0.00 [0.00, 0.16] (n=20) | 0.09 [0.03, 0.24] (n=33) | 0.04 / 0.60 | 0.24 | 0.94 | 50.4 |
| laya-multilingual | other | 146 | 0.15 [0.14, 0.15] | 0.46 [0.38, 0.54] (n=146) | 0.72 [0.61, 0.81] (n=79) | 0.46 [0.31, 0.62] (n=37) | 0.46 [0.31, 0.62] (n=37) | 0.26 / 0.71 | 0.24 | 0.99 | 54.1 |
| jevk5-lite | en | 101 | 0.66 [0.57, 0.71] | 0.75 [0.66, 0.83] (n=101) | 0.21 [0.10, 0.38] (n=29) | 0.80 [0.58, 0.92] (n=20) | 0.78 [0.59, 0.89] (n=27) | 0.64 / 1.00 | 0.19 | 0.97 | 24.8 |
| jevk5-lite | tr | 117 | 0.38 [0.27, 0.44] | 0.62 [0.52, 0.70] (n=117) | 0.23 [0.13, 0.38] (n=39) | 0.75 [0.53, 0.89] (n=20) | 0.48 [0.33, 0.65] (n=33) | 0.33 / 0.60 | 0.16 | 0.77 | 38.5 |
| jevk5-lite | other | 146 | 0.76 [0.71, 0.81] | 0.49 [0.41, 0.57] (n=146) | 0.57 [0.46, 0.67] (n=79) | 0.92 [0.79, 0.97] (n=37) | 0.92 [0.79, 0.97] (n=37) | 0.62 / 0.21 | 0.30 | 1.00 | 51.4 |

Binary tasks, F1 (EN / TR):

| Candidate | action_required | reply_expected | deadline_present | marketing | transactional | security_event | phishing_suspected | sender_type macro-F1 | urgency macro-F1 |
|---|---|---|---|---|---|---|---|---|---|
| train prior (reference) | 0.00 / 0.00 | 0.00 / 0.00 | 0.00 / 0.00 | 0.00 / 0.00 | 0.00 / 0.00 | 0.00 / 0.00 | 0.00 / 0.00 | 0.41 / 0.37 | 0.23 / 0.20 |
| gliner25-multi-decide | 0.53 / 0.41 | 0.30 / 0.15 | 0.44 / 0.45 | 0.60 / 0.57 | 0.50 / 0.51 | 0.35 / 0.31 | 0.69 / 0.52 | 0.30 / 0.33 | 0.28 / 0.37 |
| gliner25-decide | 0.54 / 0.31 | 0.20 / 0.00 | 0.47 / 0.57 | 0.92 / 0.57 | 0.51 / 0.09 | 0.55 / 0.09 | 0.62 / 0.44 | 0.32 / 0.31 | 0.44 / 0.38 |
| laya-multilingual | 0.18 / 0.43 | 0.20 / 0.34 | 0.31 / 0.26 | 0.10 / 0.07 | 0.53 / 0.52 | 0.17 / 0.13 | 0.34 / 0.15 | 0.17 / 0.23 | 0.22 / 0.20 |
| jevk5-lite | 0.62 / 0.64 | 0.74 / 0.48 | 0.51 / 0.56 | 0.78 / 0.53 | 0.45 / 0.41 | 0.41 / 0.19 | 0.56 / 0.12 | 0.97 / 0.98 | 0.48 / 0.45 |

[TARGET] check (EN / TR; `met*` = the whole 95 % interval clears the target):

| Candidate | critical_recall | important_actionable_recall | promotion_exclusion_precision | promotion_exclusion_recall | category_macro_f1 | importance_ece |
|---|---|---|---|---|---|---|
| train prior (reference) | not_met / not_met | not_met / not_met | insufficient_n / insufficient_n | not_met / not_met | not_met / not_met | met / met |
| gliner25-multi-decide | not_met / not_met | not_met / not_met | insufficient_n / insufficient_n | not_met / not_met | not_met / not_met | not_met / not_met |
| gliner25-decide | not_met / not_met | not_met / not_met | met / met | not_met / not_met | not_met / not_met | not_met / not_met |
| laya-multilingual | not_met / not_met | not_met / not_met | not_met / not_met | not_met / not_met | not_met / not_met | not_met / not_met |
| jevk5-lite | not_met / not_met | not_met / not_met | not_met / not_met | met / not_met | not_met / not_met | not_met / not_met |
<!-- bakeoff:end -->

Observations:

- **Nothing meets a [TARGET]** in English or Turkish, apart from GLiNER2.5-Decide's promotion-exclusion precision
  (1.00 on n = 3 EN / 1 TR exclusions) and JevK5-Lite's English promotion-exclusion recall (1.00, n = 7), with
  intervals that do not clear 0.95. Category macro-F1 is at most 0.66 EN and 0.38 TR against ≥ 0.85.
- **Turkish is the weak spot for every model.** JevK5-Lite, English-only by its card, is still the best Turkish
  scorer (critical recall 0.75, n = 20; Important FN rate 0.23, n = 39), but Turkish category F1 halves and it
  abstains on 23 % of Turkish mail. The models built for multilingual input do worse: GLiNER2.5-multi-Decide puts
  almost everything into `needs_review` (coverage 0.21 EN / 0.15 TR, critical recall 0.00), and laya-multilingual
  marks most important mail `not_important` (Important FN rate 1.00 EN / 0.87 TR) with ECE 0.24–0.30, as its card
  warns (ships uncalibrated).
- **A zero Important FN rate can be pure abstention:** GLiNER2.5-multi-Decide's 0.00 comes with 0.00 critical
  recall and an override burden of 78–97 per 100 messages. Burden, coverage and recall are always read together.
- **Calibration:** every candidate's importance ECE (0.08–0.30) is worse than the constant train prior (0.04). Zero-
  shot probabilities on this taxonomy are not usable as calibrated scores without a fitted temperature (P2.08).
- **Licenses:** all audited weights are Apache-2.0 or MIT, but only mmBERT documents its data. The GLiNER2.5 and Laya
  weights have undisclosed training data, and JevK5-Lite's best scores come with share-alike training sets and
  OpenAI-terms synthetic data: a legal read is needed before shipping any of them as the product model, which
  favours the own fine-tune on a documented encoder (mmBERT class) with our licensed/synthetic data.
- **Implication for P2.07/P2.08:** serving runtime work should target an encoder of the GLiNER/JevK5-Lite/mmBERT size
  class (287–437M); the quality gate cannot be reached zero-shot, so P2.08 runs the fine-tune dry run on the train
  split (synthetic) and the licensed set (M15), and re-scores Laya English with the others.

## Observations (P2.05)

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

- P2.07: serving runtime latency/cost (ONNX parity, INT8/FP32, p95) for the 287–437M encoder class.
- P2.08 (pending M15): licensed two-annotator EN/TR set, adjudication, fine-tune dry run, re-run of this bake-off
  (with Laya English), the single hold-out look, final verdict and launch-language proposal.
- Before any candidate ships: legal read of undisclosed training data (GLiNER2.5, Laya) and of JevK5-Lite's
  share-alike / OpenAI-terms training data.
