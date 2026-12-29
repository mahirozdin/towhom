# ADR-0008: Decision model: selection criteria, benchmark corpus, licenses, serving runtime

- **Status:** Accepted (constraints) — G-06 zero-shot fail, fallback fine-tune path; model choice pending M15
- **Date:** 2026-12-03
- **Sources:** blueprint §10, §4.2–4.3, §2.1, §5.4, §5.6, §14.1, §15.1, §15.2, §16.2, §19.1, §20.2, §20.3; owner decision D-11
- **Invariants:** I-02, I-05, I-15

## Context

v1.0 classified with a rules fast-path + encoder + optional custom scorer. v2.0 replaced this with **one small open-weights
decision model on the backend — no LLM, no hand-written routing rules** (D-11, [decision log](../reference/decisions.md)).
Classification is free on every plan with identical model and quality ([commercial model](../product/commercial-model.md)),
runs 24/7 because all mail passes the backend ([ADR-0005](0005-server-side-sync-and-credential-vault.md)), and must reach
English and Turkish quality targets. Zero-shot quality (especially Turkish and the importance task) and Important false
negatives are High risks ([risks](../reference/risks.md)).

## Decision

- **[DECISION]** ([decision engine](../architecture/decision-engine.md)): one small, open-weights decision model on the
  backend reads a state and chooses among labels; it does not generate text. **No LLM** is called for classification, on any
  plan, ever. **No hand-written rule engine** routes or decides categories or importance. No inference on client devices.
  Multilingual or trainable; English and Turkish quality are release gates. Same model on every plan and in the self-hosted
  image. Model availability problems never hide mail: messages are `pending` and visible.
- Clarifications: deterministic feature extraction is not a rule; user overrides (VIP, never-important, Screener allow/deny,
  corrections) are explicit user choices applied after the model; query filters are not classification.
  The same holds for a filter the user writes for a folder: it gives no category or importance and never enters the engine ([ADR-0037](0037-user-folders-and-filters.md), 2026-12-29).
- **[DESIGN]** Pipeline: transient fetch → deterministic preprocessing → serialized state (header facts + user-context facts +
  clean text) → fixed task set in one batched pass → custom box labels → calibration → user overrides → versioned commit.
  Fixed task set (taxonomy v1): `category` (multi-label), `sender_type`, `importance`, `action_required`, `reply_expected`,
  `urgency`, `deadline_present`, `marketing`, `transactional`, `security_event`, `phishing_suspected`.
- Safety constraints: the model is not instruction-following (email text is data); confidence alone never authorizes
  sending, deleting or moving; header facts are features, not trust decisions (SPF/DKIM/DMARC only from the provider's trusted
  `Authentication-Results`). Personalization enters only as context facts; no hand-tuned boosts.
- **Selection criteria:** open weights with redistribution rights compatible with the project license; documented
  provenance; reproducible evaluation on our email benchmark; calibration quality; CPU/GPU cost per million messages. No
  closed or hosted classification service (the hosted "Jev" API is an interaction-style inspiration only).
- **Benchmark corpus and data:** stratified corpus, English and Turkish first plus quality samples in other languages;
  synthetic and explicitly licensed/consented data only; **user mail is never used for global training or fine-tuning**
  (I-15); public corpora only after usage-rights and PII checks; every artifact stores hash, revision, tokenizer, model card
  and dataset datasheet. Labeling, metrics and **[TARGET]** quality/latency numbers: [decision engine](../architecture/decision-engine.md).
- **Licenses:** model weights and datasets get their own license review; license recorded per artifact under `models/`;
  model weights are checksum-pinned.
- **Serving runtime (feasibility benchmark gate G-06 (blueprint P0), not selected; interim P2.07 direction: ONNX Runtime in-process, see below):** ONNX Runtime in-process or an isolated model-serving sidecar (Python
  `gliner2` or equivalent); deployed as the `decision-model` service ([deployment](../self-hosting/deployment.md)) in a warm pool.
- **Open:** model choice, thresholds and launch language list ([open items](../reference/open-items.md)).

### Pending evidence (G-06)

- **Question:** Bake-off on the English + Turkish email benchmark: quality, calibration, latency, cost, license.
- **Candidates (not selected):** Fastino **GLiNER2.5-multi-Decide** (primary candidate; verify multilingual-weights license,
  Turkish quality, latency, ONNX export parity); Fastino **GLiNER2.5-Decide** (≈340M, DeBERTa-v3-large based, Apache-2.0,
  English only; baseline and serving-path reference); **Laya** and other open Jev-style decision models (e.g. JevK5 family
  reproductions); **own fine-tune** of the selected model or a multilingual encoder (mmBERT class).
- **Evidence required:** benchmark results per language with confidence intervals and sample sizes, calibration, latency for
  CPU INT8 / CPU FP32 / GPU, cost per million messages and license review, in `docs/benchmarks/` and this ADR.
- **Fallback (blueprint):** fine-tune path; launch language list reduced with conservative (needs-review) fallback.
- **Benchmark corpus and evaluator (P2.05, 2026-12-08):** synthetic EN+TR corpus `g06-corpus-1` (1,378 messages:
  1,186 EN/TR over every §10.6 content × form stratum, 192 evaluation-only samples in de/fr/es/ar/hi/zh/ja/ko),
  datasheet, leak-free time-ordered stratified splits, SHA-256-locked hold-out, and the §10.6 metrics with Wilson /
  bootstrap intervals, tested — [G-06 decision model benchmark](../benchmarks/g06-decision-model.md). No candidate
  model has been scored yet (P2.06). Synthetic data only (I-15); the licensed two-annotator set is P2.08 (pending M15).
- **License audit and zero-shot bake-off (P2.06, 2026-12-08):** seven candidates audited at pinned revisions
  ([audit table](../benchmarks/g06-decision-model.md#license-and-provenance-audit-p206)): all weights Apache-2.0 or
  MIT; GLiNER2.5 and Laya training data undisclosed; JevK5-Lite trained partly on share-alike sets and OpenAI-terms
  synthetic data (legal read needed before shipping); **JevK5 (4B decoder) excluded under I-05**; laya used only as
  its classic encoder (its default 0.5 engine reads with a frozen LLM). Four encoders scored zero-shot on the
  synthetic test split (EN n = 101, TR n = 117): none reaches a [TARGET]; best JevK5-Lite (English-only) with
  category macro-F1 0.66 EN / 0.38 TR and critical recall 0.80 / 0.75 (n = 20); both multilingual models
  (GLiNER2.5-multi-Decide, laya-multilingual) fall below the train-prior reference on importance; every importance
  ECE 0.08–0.30. Interim reading: zero-shot is insufficient, the blueprint fallback (fine-tune of an open encoder,
  mmBERT class or the selected decision model) is the expected path — [G-06 benchmark](../benchmarks/g06-decision-model.md#zero-shot-bake-off-p206).
- **Serving runtime (P2.07, 2026-12-08):** GLiNER2.5-multi-Decide and GLiNER2.5-Decide measured in four runtimes
  on the dev-machine CPU (4 threads, shared machine, load 13–35; [serving table](../benchmarks/g06-decision-model.md#serving-runtime-p207)):
  the FP32 ONNX encoder export is exact (max |Δlogit| ≤ 8.1e-06, every decision identical); ONNX Runtime FP32
  in-process is about 2× faster than the `gliner2` sidecar at p50 (1.9 s vs 3.9 s, multi-Decide); dynamic INT8
  changes 9.5–13.4 % of decisions (below the 95 % agreement bar). No runtime approaches the [TARGET]s: best p95
  3.4 s (fixed set, < 50 ms) and 1.6 s (custom boxes, < 150 ms); 2,800–5,200 CPU core-hours per million messages;
  cold start 18–29 s and RSS 1.9–3.4 GB at batch 1 (multi-Decide). Cause: gliner2 encodes the 744-token question set with every
  message (~1,030 tokens per pass). Preprocessing (serialization only) p95 0.06 ms. GPU and reference server:
  pending M12.
- **Interim verdict (serving):** ONNX Runtime in-process is the preferred runtime direction (exact export, fastest,
  no Python sidecar in the image); a schema-prompted GLiNER2 pass on CPU is not viable at the latency or cost
  targets. The P2.08 fine-tune targets fixed classification heads over the text only and is re-measured with the
  same harness on the reference server and GPU (M12). INT8 needs static/calibrated quantization before use.
- **Result:** Partial — license audit, zero-shot ranking and serving-runtime comparison done (synthetic, dev
  machine); licensed set, fine-tune dry run and final verdict P2.08 (pending M15); reference-server/GPU latency
  pending M12. No model selected.

## Alternatives

- **Rules fast-path + encoder + optional custom scorer (v1.0)** — removed; hand-written rule classification is on the removed list.
- **LLM-based classification** — removed from product; generative AI stays in the [AI gateway](../architecture/ai-gateway.md).
- **Closed/hosted classification API (e.g. hosted Jev)** — rejected by the selection criteria.
- **On-device inference** — removed (D-10, I-02). Other candidates above remain alternatives until G-06.

## Consequences

- Every message costs inference: the main variable cost of the free tier ([capacity and cost](../benchmarks/capacity-and-cost.md)).
- Quality risk is mitigated by conservative thresholds, needs-review, "possibly missed" view, overrides and the fine-tune path.
- Under overload, classification degrades to visible delay; it is never silently disabled.

## Enforcement

- **E11** no-LLM, no-rule classification: architecture test (`decision-engine` must not depend on `ai-gateway`) plus code
  review (I-05). **E12** English/Turkish quality. **E06** overload keeps pending visible.
- `invariants:check` **INV-CLIENT-AI** (I-02). I-15: review + telemetry/log schema allowlist.
- Regression suite on every model or preprocessing change; calibration checks ([testing](../quality/testing.md)). Rule `.claude/rules/decision-engine.md`.
- Phase wiring (TODO): G-06 bake-off in P2; decision engine in P9; boxes/overrides in P10; E06/E11/E12 in P17.
