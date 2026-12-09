# Model card: gliner25-multi-decide

> Recorded 2026-12-09 — P9.02 · Status: **interim candidate, not selected** ([ADR-0008](../../../docs/adr/0008-decision-model.md))

| Field | Value |
|---|---|
| Source | `fastino/GLiNER2.5-multi-Decide` @ `36e46e4c94b7307e8bd59b23b6dfa36519a23269` (Hugging Face) |
| `model_version` | `gliner25-multi-decide@36e46e4c94b7` |
| Architecture | Decision encoder (GLiNER2.5, mDeBERTa-v3-base encoder); label-conditioned scoring, no generated tokens (I-05) |
| Parameters | 287M (publisher's card) |
| Base models | `fastino/gliner2.5-multi-v1` (Apache-2.0), mDeBERTa-v3-base (MIT) |
| Tokenizer | `tokenizer.json`, `DebertaV2Tokenizer` (SentencePiece unigram), special tokens in `tokenizer_config.json` |
| Languages | "multilingual" per the card; no per-language list and no Turkish result published |
| Weights license | Apache-2.0 — [LICENSE.md](LICENSE.md) |
| Training data | Not published — [DATASHEET.md](DATASHEET.md) |
| Pinned files | `manifest.json` (size + SHA-256 of every loaded file); weights are not in git |

## Intended use in ToWhom

Backend-only decision model for the fixed task set (taxonomy v1) and custom box labels
([decision engine](../../../docs/architecture/decision-engine.md)). It is pinned so that serving, calibration,
availability and rollout (P9.03–P9.09) are built and measured against a real artifact. It is **not** the selected
model: selection waits for the G-06 verdict (P2.08, pending M15) and may be replaced by a fine-tune (P9.08).
Never run on a client (I-02); never fed user mail for training (I-15).

## Our measurements (not the publisher's)

From the G-06 bake-off on the synthetic corpus `g06-corpus-1`, dev machine, zero-shot
([G-06 benchmark](../../../docs/benchmarks/g06-decision-model.md)):

- Quality: below every [TARGET] for English and Turkish; importance below the train-prior reference (P2.06).
- Serving (P2.07): ONNX FP32 export exact (max |Δlogit| ≤ 8.1e-06); ONNX Runtime FP32 in-process p50 1.9 s on
  a shared CPU; dynamic INT8 changes 9.5–13.4 % of decisions (not usable without calibrated quantization).

## Publisher's claims (not verified by us)

56.7 % exact match on `fastino/fast-decisions` (English suite, the publisher's own benchmark).

## Known limitations

- Training data undisclosed (provenance flag in the G-06 audit).
- Scores are not calibrated probabilities; calibration is P9.04.
- The schema-prompted pass encodes the whole question set with every message (~1,030 tokens), far from the
  latency [TARGET]s.
