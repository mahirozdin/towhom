---
paths:
  - "backend/crates/decision-engine/**"
  - "models/**"
---
# Decision engine — critical path

- **K1 extra gate:** `npm run verify:task -- <path>` plus the E11 architecture test (`decision-engine` must not
  depend on `ai-gateway`; zero LLM calls, no rule-engine decision) and the per-language (English + Turkish)
  model regression suite on every model or preprocessing change (wired in TODO P9; bake-off evidence G-06).
- **Invariants:** I-05 (one open-weights model, no LLM/rules), I-15 (never train on user mail).
- **Must:**
  - One small open-weights decision model on the backend; same model and quality on every plan and self-hosted.
  - Fixed task set (taxonomy v1): `category` (multi-label), `sender_type`, `importance`, `action_required`,
    `reply_expected`, `urgency`, `deadline_present`, `marketing`, `transactional`, `security_event`, `phishing_suspected`.
  - Pipeline order: deterministic preprocessing → serialized state → fixed task set (one batched forward pass) →
    custom box labels (bounded batch) → calibration → apply user overrides → versioned classification commit.
  - Commits carry `model_version`, `taxonomy_version`, `message_revision`; a stale result is discarded.
  - Model unavailable or overloaded → the message is `pending` and visible; free classification degrades to
    visible delay, never silently off.
  - `user_overrides` are stored apart from model outputs, applied last (`provenance: user_override`), survive upgrades.
  - Every model artifact records hash, revision, tokenizer, model card, dataset datasheet and license;
    weights are checksum-pinned.
  - Semantic box scores are cached by `box_id + box_version + model_version + message_revision`.
- **Never:**
  - Call an LLM or `ai-gateway` from the classification path, on any plan, ever.
  - Add hand-written routing rules, boosts or penalties; per-user context enters only as facts in the state.
  - Train or fine-tune a global model on user mail; use public corpora before usage rights and PII are checked.
  - Persist deadline text, amounts or other PII from outputs; treat opening a message as an importance signal.
  - Let model confidence alone authorize sending, deleting or moving anything.
  - Run any inference on a client device.
- **Traps:**
  - A score is not a probability unless calibrated; example thresholds are not real values.
  - The model is not instruction-following: "ignore previous instructions" in an email is data.
  - Headers can be spoofed: header facts are features, not trust decisions; SPF/DKIM/DMARC only from the
    provider's trusted `Authentication-Results`.
  - Head + tail truncation may hide legal, payment or security content → raise uncertainty, never certainty.
  - Splits by thread/sender/domain/time, no duplicate campaigns across train/test; the locked hold-out is never tuned on.
- **Detail:**
  - [Decision engine](../../docs/architecture/decision-engine.md) ([pipeline](../../docs/architecture/decision-engine.md#pipeline),
    [output and safety rules](../../docs/architecture/decision-engine.md#output-and-safety-rules),
    [training and evaluation](../../docs/architecture/decision-engine.md#training-and-evaluation-plan))
  - [Smart boxes](../../docs/product/smart-boxes.md) · [Acceptance matrix](../../docs/quality/acceptance-matrix.md)
  - [ADR-0008](../../docs/adr/0008-decision-model.md) · [ADR-0019](../../docs/adr/0019-virtual-boxes-never-mutate-provider.md)
