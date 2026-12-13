# G-06 decision model: benchmark, license audit, zero-shot bake-off and serving runtime

> Last updated: 2026-12-09 — P9.04
> Source: [ADR-0008](../adr/0008-decision-model.md) (pending evidence G-06), [decision engine — training and evaluation plan](../architecture/decision-engine.md#training-and-evaluation-plan), blueprint §10.2, §10.6, TODO P2.05–P2.07 · Owner of: the G-06 benchmark corpus as built, its split and hold-out policy, the evaluator's metric definitions, the sample-size limits of the synthetic set, the license/provenance audit of the §10.2 candidates and their zero-shot results, the serving-runtime benchmark (ONNX parity, latency, cold start, RSS, cost) (licensed set and final verdict: P2.08)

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

## Serving runtime (P2.07)

**Question (G-06, P2.07 part):** does ONNX Runtime reproduce the gliner2 model, and is ONNX Runtime in-process or a
`gliner2` sidecar the faster serving path, against p95 < 50 ms (fixed task set), < 150 ms (custom boxes) and < 5 ms
(preprocessing)? **Answer: the FP32 ONNX export is exact and ONNX Runtime in-process is the faster path (about 2× faster
than the sidecar at p50), but no runtime comes near the latency [TARGET]s on CPU: p95 is 3.4 s for GLiNER2.5-multi-Decide
(ORT FP32) against 50 ms. Dynamic INT8 changes too many decisions to use as is.** Dev-machine CPU only; the
reference server and GPU are pending M12.

Method:

- Command: `spikes/G-06/scripts/serving.sh` (record: `results/<candidate>/serving.json`, bench `g06-serving-1`);
  [g06/serving.py](../../spikes/G-06/g06/serving.py) runs each runtime in a fresh process (clean cold start and
  RSS). Same model revision and weight pins as P2.06, same serialized state and question set `g06-questions-1`.
- Runtimes: `torch` = gliner2 2.2.0 on PyTorch 2.15.0 FP32 in-process (the parity reference); `sidecar` = the same
  model behind a local HTTP sidecar (stdlib server, keep-alive client, JSON; latency is the full round trip);
  `ort-fp32` = the encoder exported with the torch.onnx dynamo exporter (opset 18) and run by ONNX Runtime 1.32.0;
  `ort-int8` = that export after ONNX Runtime dynamic INT8 weight quantization. In the ORT runtimes only the encoder
  runs in ONNX Runtime; tokenization, schema prompt, label-embedding gather and the per-label head stay in gliner2.
- Workloads: synthetic `test` split only (hold-out locked), first 24 EN + 24 TR messages for the fixed task set
  (11 tasks in one pass), first 12 EN + 12 TR for a bounded custom-box batch (`g06-boxes-1`: one multi-label head of
  8 user boxes); batch 1, warm (3 warm-up calls); batch-8 throughput on the 48 fixed-set messages. Preprocessing is
  the spike's state serialization (no MIME decode) over the 364 test messages × 5.
- Parity bars, set before the run: FP32 max |Δlogit| ≤ 1e-3 against torch; INT8 decision agreement ≥ 95 %
  (decisions decoded as in the evaluator: category p ≥ 0.5, every other task arg-max).
- Cost: CPU core-hours per million messages = threads ÷ batch-8 throughput × 10⁶ ÷ 3600; no price per core-hour is
  assumed (it comes with the M12 hosting decision).
- Machine: Intel Xeon W-2295 (20 logical CPUs, no GPU), 4 intra-op threads per runtime, Python 3.14.4, on the
  shared Ubuntu dev machine with a load average of 13–35 during the runs (recorded per candidate). Latencies are
  therefore inflated and noisy, and the runtime ranking holds only roughly; they are not reference-server numbers.

<!-- serving:start -->
| Candidate | Runtime | Fixed set p50 / p95 ms | Boxes p50 / p95 ms | Batch-8 msg/s | Core-h / 1M msgs | Cold start s (ready / first call) | RSS MiB after batch-1 (current / peak) | Parity vs torch |
|---|---|---|---|---:|---:|---|---|---|
| gliner25-multi-decide | torch | 2956 / 7654 | 574 / 1939 | 0.21 | 5216 | 19.9 / 5.33 | 1868 / 2820 | reference |
| gliner25-multi-decide | sidecar | 3905 / 9347 | 349 / 2694 | – | – | 28.7 | 1874 / 2817 | max abs Δlogit 0.0e+00, decisions 100.0 % (0/48 msgs differ) |
| gliner25-multi-decide | ort-fp32 | 1890 / 3355 | 266 / 2363 | 0.36 | 3112 | 20.4 / 2.67 (session 2.6) | 3391 / 3391 | max abs Δlogit 8.1e-06, decisions 100.0 % (0/48 msgs differ) |
| gliner25-multi-decide | ort-int8 | 1496 / 4251 | 427 / 1615 | 0.40 | 2813 | 17.7 / 3.12 (session 0.7) | 3405 / 3405 | max abs Δlogit 2.0e+00, decisions 90.5 % (33/48 msgs differ) |
| gliner25-decide | torch | 6261 / 15339 | 1852 / 7800 | 0.09 | 13072 | 26.2 / 8.11 | 2476 / 4225 | reference |
| gliner25-decide | sidecar | 8103 / 24850 | 1833 / 9049 | – | – | 63.0 | 1591 / 4184 | max abs Δlogit 0.0e+00, decisions 100.0 % (0/48 msgs differ) |
| gliner25-decide | ort-fp32 | 3516 / 7118 | 574 / 4408 | 0.16 | 7032 | 39.9 / 7.05 (session 9.6) | 5142 / 5142 | max abs Δlogit 5.8e-06, decisions 100.0 % (0/48 msgs differ) |
| gliner25-decide | ort-int8 | 2931 / 5971 | 829 / 2089 | 0.21 | 5241 | 31.4 / 4.02 (session 3.1) | 4840 / 4840 | max abs Δlogit 1.4e+00, decisions 86.6 % (39/48 msgs differ) |

| Candidate | Tokens per message, fixed set (mean / p95 / schema only) | Boxes (mean / schema only) | Preprocessing p50 / p95 ms | ONNX FP32 / INT8 MiB | [TARGET] fixed < 50 / boxes < 150 / preprocessing < 5 ms (best runtime) |
|---|---|---|---|---|---|
| gliner25-multi-decide | 1030 / 1324 / 744 | 478 / 179 | 0.004 / 0.057 | 1061 / 309 | not_met (3355) / not_met (1615) / met (0.057) |
| gliner25-decide | 897 / 1339 / 622 | 447 / 138 | 0.004 / 0.061 | 1660 / 565 | not_met (5971) / not_met (2089) / met (0.061) |
<!-- serving:end -->

Observations:

- **ONNX parity is exact in FP32:** max |Δlogit| 8.1e-06 (multi-Decide) and 5.8e-06 (Decide) over 1,680 logits,
  every decision identical. The sidecar returns bit-identical logits (same torch model, JSON round trip).
- **ONNX Runtime in-process beats the sidecar:** p50 1.9 s against 3.9 s (multi-Decide) and 3.5 s against 8.1 s
  (Decide); batch-8 throughput is 1.7× torch. The sidecar adds a Python process, HTTP and JSON on top of the same
  torch compute and was slower than in-process torch on the fixed set for both models.
- **Dynamic INT8 is not usable as is:** decision agreement 90.5 % (33 of 48 messages change at least one decision)
  and 86.6 % for Decide, below the 95 % bar, with max |Δlogit| 1.4–2.0; it cuts the encoder file 3× but brings only
  11–31 % more throughput. Static (calibrated) quantization or a quantization-aware fine-tune would be needed (P2.08).
- **The schema prompt is most of the input:** gliner2 encodes the question set together with the message, so a
  fixed-set pass reads ~1,030 tokens of which 744 are the schema (622 for Decide), and DeBERTa attention cost
  grows faster than linearly with length. The custom-box pass (179 schema tokens) is 3–7× faster at p50 for the
  same reason. Every message pays for the full question set on every call.
- **Memory and cold start:** batch-1 RSS 1.9 GB (torch/sidecar) to 3.4 GB (ORT, the session arena on ~1,300-token
  inputs) for multi-Decide; batch 8 raised the ORT process to 10.6 GB (15.1 GB for Decide) against a torch peak
  of 6.2 GB (8.4 GB), so an ORT worker needs an arena cap or bounded batch length. Cold start to the first answer is
  18–29 s for multi-Decide and 26–63 s for Decide; most of it is loading gliner2/torch (12–22 s), the ORT session itself takes 0.7–9.6 s.
- **Cost at these rates:** 2,800–5,200 core-hours per million messages for multi-Decide on CPU (5,200–13,000 for
  Decide), i.e. 0.2–0.4 messages/s per 4-thread worker where the illustrative example in
  [capacity and cost](capacity-and-cost.md) assumes 50/s: this model in this form is not a viable CPU serving path.
- **Interim reading:** keep ONNX Runtime in-process as the serving direction (exact FP32 export, fastest path, no
  Python sidecar in the backend image) but not with a schema-prompted GLiNER2 pass. The P2.08 fine-tune should use
  fixed classification heads over the text only (the ~290 text tokens instead of ~1,030 per message; latency effect
  not measured here) and be re-benchmarked with this harness on the reference server and on GPU (M12).
- Preprocessing (state serialization) is far below 5 ms (p95 0.06 ms), but it excludes MIME decoding and
  tokenization; the backend's Rust preprocessing is measured when it exists (P9).
- **Backend Rust preprocessing (P9.01, 2026-12-09):** end to end per message (MIME parse, HTML pass, quote/signature
  segmentation, language tag, header facts, clean text, head + tail truncation, state serialization), tokenization
  excluded. Corpus: the four P9.01 golden fixtures (EN receipt, TR reply with quote and signature, HTML-only, prompt
  injection) plus one 11 kB plain-text message, n = 275 warm samples; dev machine (20 cores, shared, load ~24).
  Release build: p50 0.28 ms, p95 1.38 ms; debug build: p50 0.42 ms, p95 3.42 ms — both under the [TARGET]
  p95 < 5 ms on this small corpus. Command: `cargo test --release -p decision-engine --test preprocess p95 --
  --nocapture` (the debug run is the K1 assertion). Reference server: pending M12.
- **Load-proof assertion (P9.14, 2026-12-12):** the K1/K2 test now measures under 2 busy threads per core and takes
  each sample as the fastest of 9 back-to-back runs (other load only adds time); `mime` and `decision-engine` are
  built with `opt-level = 3` in the dev profile (assertions stay on). Unchanged method plus load: p95 23–73 ms
  (red); min-of-9 alone in debug: p95 4.0–8.6 ms (still flaky); both together: p95 1.1–1.6 ms over 6 loaded runs,
  same corpus and bound.

### Serving pool (P9.03)

Serving-layer cost of the backend `ModelPool` (queue, batching, dispatch, registry output check, reply) with a
zero-cost test backend, so **model compute is not included**: end-to-end latency = this + the model's pass time
(interim GLiNER2.5-multi-Decide on CPU: P2.07 table above). Command: `cargo test --release -p decision-engine
--test serving serving_overhead -- --nocapture` (the debug run is the K1 assertion, p95 < 50 ms). Setup: 4 workers,
8 concurrent clients, `max_batch` 8, `max_wait` 2 ms, one custom label per message, n = 1,120 warm samples per run;
dev machine (20 logical CPUs, shared, load average 33–36 on 2026-12-09).

| Build | Runs | p50 ms | p95 ms |
|---|---:|---|---|
| release | 3 | 2.12–2.14 | 2.24–2.36 |
| debug | 1 | 2.45 | 3.58 |

The p50 is dominated by `max_wait` (2 ms here; a single queued message waits that long for a batch to fill), so
the pool adds ~0.1–0.4 ms of its own at p95. Real-model numbers on the reference server: pending M12 and the
selected model (P2.08, M15).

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

- Calibration record (P9.04 built the mechanism; no record exists): per-language ECE/Brier before and after
  Platt, the importance band and its per-language sample sizes need the selected model and its held-out
  calibration set (P2.08, M15). Calibration quality and per-language latency of P9.04: NOT RUN for that reason.
- Reference-server and GPU serving numbers (pending M12): re-run `scripts/serving.sh` there.
- P2.08 (pending M15): licensed two-annotator EN/TR set, adjudication, fine-tune dry run, re-run of this bake-off
  (with Laya English), the single hold-out look, final verdict and launch-language proposal.
- Before any candidate ships: legal read of undisclosed training data (GLiNER2.5, Laya) and of JevK5-Lite's
  share-alike / OpenAI-terms training data.
