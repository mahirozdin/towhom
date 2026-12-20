# Decision Model Engine (classification)

> Last updated: 2026-12-17 — P10.11
> Source: blueprint §10.1–§10.6 · Owner of: how messages are classified — decisions and constraints, candidate models, the pipeline, personalization, user overrides, and the training/evaluation plan

Related decisions: [ADR-0008 decision model](../adr/0008-decision-model.md) (constraints accepted; model choice pending gate G-06).
Invariants: I-05, I-06, I-15, I-02 (see `AGENTS.md`). What the model's outputs mean for the user (boxes, importance policy, custom boxes, Screener) is owned by [smart-boxes.md](../product/smart-boxes.md).

## Decisions

**[DECISION]**

- Classification is done by **one small, open-weights decision model running on the backend** ("System 1" style: it reads a state and chooses among labels; it does not generate text).
- **No LLM** is called for classification, on any plan, ever. **No hand-written rule engine** routes or decides categories or importance. (Invariant **I-05**; verified by acceptance test E11 in [acceptance-matrix.md](../quality/acceptance-matrix.md): `decision-engine` must not depend on `ai-gateway` (`arch:check`), and [`tests/no_llm_no_rule.rs`](../../backend/crates/decision-engine/tests/no_llm_no_rule.rs) runs the classification path under a seccomp egress spy and checks that, with the model's answer fixed, rule-bait mails all get the same decision.)
- **No inference on client devices.** (Invariant I-02.)
- The model must understand multiple languages or be trainable to do so. English and Turkish quality are release gates (gate G-06 in [implementation-plan.md](../reference/implementation-plan.md); acceptance test E12).
- Free on every plan with the same model and quality. Self-hosted instances run the same model image.
- Model availability problems never hide mail: affected messages are `pending` and visible.

### Clarifications

Clarifications that keep this consistent:

- *Feature extraction is not a rule.* Deterministic preprocessing turns a message into a serialized state (header facts + cleaned text). It makes no decisions.
- *User overrides are not rules.* VIP, never-important, Screener allow/deny and per-message corrections are explicit user choices applied after the model (see [User overrides](#user-overrides)).
- *Query filters are not classification.* Date, mailbox, sender and attachment filters in boxes and search are ordinary list filters.

<sub>Blueprint §10.1</sub>

## Candidate models

**Not yet selected — [GATE: Feasibility gate G-06 bake-off]** (see [implementation-plan.md](../reference/implementation-plan.md); the decision is recorded in [ADR-0008](../adr/0008-decision-model.md) and tracked in [open-items.md](../reference/open-items.md)). Every row below is a candidate; none has been evaluated or chosen.

| Candidate | Role | To verify |
|---|---|---|
| Fastino **GLiNER2.5-multi-Decide** | Primary candidate: multilingual decision encoder with call-time label sets | License of the multilingual weights, Turkish quality, latency, ONNX export parity |
| Fastino **GLiNER2.5-Decide** (≈340M, DeBERTa-v3-large based, Apache-2.0, English) | English baseline and reference for the serving path | English only by design |
| **Laya** and other open Jev-style decision models (e.g. JevK5 family reproductions) | Alternatives for comparison | Maturity, license, multilingual coverage, calibration |
| **Own fine-tune** of the selected open decision model or a multilingual encoder (mmBERT class) | Fallback and long-term path if zero-shot quality is insufficient, especially for Turkish and for the importance task | Licensed/synthetic training data, reproducible pipeline, test split hygiene |

The hosted, closed "Jev" API is an inspiration for the interaction style (typed questions over a state), not a dependency: no closed or hosted classification service is used.

### Selection criteria

- Open weights with redistribution rights compatible with the project license ([licensing.md](../self-hosting/licensing.md)).
- Documented provenance.
- Reproducible evaluation on our email benchmark (see [Training and evaluation plan](#training-and-evaluation-plan)).
- Calibration quality.
- CPU/GPU cost per million messages.

<sub>Blueprint §10.2</sub>

## Pipeline

```mermaid
flowchart LR
  A[Provider change] --> B[Fetch headers + minimal body<br/>transient]
  B --> C[Deterministic preprocessing:<br/>MIME decode, HTML to text, quote/signature<br/>segmentation, language tag, truncation]
  C --> D[Serialize state:<br/>header facts + user-context facts + clean text]
  D --> E[Decision model: fixed task set<br/>one batched forward pass]
  E --> F[Custom box labels for this user<br/>bounded batch]
  F --> G[Calibration: scores and decisions]
  G --> H[Apply user overrides]
  H --> I[Versioned classification commit]
  I --> J[Smart views / push / webhooks]
```

The body is fetched transiently and never persisted (invariant **I-06**); the commit rule (only if `message_revision` and `model_version` still match) is in [sync.md](sync.md#cursor-and-commit-rules). Custom box labels come from [smart-boxes.md](../product/smart-boxes.md); webhooks from [../api/webhooks.md](../api/webhooks.md).

### Serialized state

**Serialized state (illustrative):**

```text
[HEADERS] list_unsubscribe: yes | list_id: yes | auto_submitted: no | precedence: bulk
          from_domain: example-shop.com | reply_to_differs: no | to_me_direct: no | recipients: 1
[USER CONTEXT] replied_to_sender_before: no | prior_threads_with_sender: 0 | sender_is_vip: no
               thread_started_by_user: no | account_role: business
[SUBJECT] Your order has shipped
[BODY] Hello, your order 1234 left our warehouse today ...
```

**As built (P9.01, [`decision-engine` preprocessing](../../backend/crates/decision-engine/src/preprocess.rs)):** the
state has six sections in fixed order — `[HEADERS]`, `[AUTH]`, `[USER CONTEXT]`, `[TEXT]`, `[SUBJECT]`, `[BODY]`;
the format and golden examples are in [`state.rs`](../../backend/crates/decision-engine/src/state.rs) and
`backend/crates/decision-engine/tests/golden/`. Preprocessing is deterministic (no clock, randomness, network or
model) and decides nothing:

- *Text:* the top-level parts of one kind (plain when it has text, else HTML through the `mime` sanitizer pass);
  author's text and forwarded content kept, quoted history and signatures left out and listed in `omitted`;
  invisible/bidi characters dropped, whitespace collapsed, at most one blank line; head 1,100 + tail 400 characters
  of a body over 1,600 with ` [...] ` between and `truncated: yes (N chars omitted)` in the state, so calibration
  can raise uncertainty (never certainty). Email text spelling a section marker is rewritten `[X]` → `(X)`; the
  model treats everything after `[SUBJECT]`/`[BODY]` as data.
- *Header facts:* `List-Unsubscribe`, `List-Id`, `Auto-Submitted`, `Precedence`, `From` domain, Reply-To/Sender
  differing from From, the account's own address in To/Cc, recipient count, reply, top-level attachments —
  features written by the sender. `[AUTH]` SPF/DKIM/DMARC is filled only by the caller from the provider's trusted
  context, else `unknown`; an `Authentication-Results` header inside the message is never read.
- *`sender_context`:* lifetime reply count, last time the user wrote to the sender (received mail is not contact),
  and decayed reply/received counters (half-life 30 days, an engineering default; stored as the row's
  `decayed_counters` object). They enter the state only as buckets (`replies_total` 0/1/2-5/6-20/21+, decayed level
  none/low/medium/high, `last_contact` day/week/month/quarter/year/older), next to `sender_is_vip`,
  `thread_started_by_user` and `account_role` — facts, never boosts.
- Latency (end to end incl. MIME parse) is recorded in [G-06 benchmark](../benchmarks/g06-decision-model.md#serving-runtime-p207).

### Fixed task set (taxonomy v1)

`category` (multi-label), `sender_type`, `importance`, `action_required`, `reply_expected`, `urgency`, `deadline_present`, `marketing`, `transactional`, `security_event`, `phishing_suspected`.

The user-facing taxonomy and importance policy built on these tasks are in [smart-boxes.md](../product/smart-boxes.md).

**As built (P9.03, [`tasks.rs`](../../backend/crates/decision-engine/src/tasks.rs)):** `TaskRegistry::taxonomy_v1()`
(`taxonomy_version` 1) names the eleven tasks above in that order with the label sets of
[smart-boxes.md](../product/smart-boxes.md) (category 11 labels multi-label; `sender_type`, `importance`, `urgency`
single-label; seven binary tasks scored as `yes`), using the neutral G-06 question set `g06-questions-1`. A custom
box label (`box_id`, `box_version`, text) is user data: invisible characters dropped, one line, section markers
neutralized, at most 300 characters, never printed by `Debug`.

### Serving

**As built (P9.03, [`serving.rs`](../../backend/crates/decision-engine/src/serving.rs)):** `ModelPool` starts
`workers` threads, each owning one in-process `DecisionBackend` (the model runtime over a verified `ModelArtifact`).
Every backend is loaded and warmed with a built-in synthetic state (one fixed pass + one custom pass, outputs
checked) in parallel before the pool reports ready; workers that disagree on `model_version` fail the start. A
worker takes up to `max_batch` queued messages (waiting at most `max_wait` to fill the batch), runs **one**
fixed-set forward pass over the whole batch, then each message's custom labels in passes of at most 16
(`MAX_CUSTOM_LABELS_PER_PASS`), and replies with raw, uncalibrated scores plus `model_version`,
`taxonomy_version` and the echoed `message_revision`. Output is checked against the registry: a missing task or
label, a wrong count or a score outside [0, 1] is `InvalidOutput`, never a zero. A full queue is `Overloaded`, no
ready worker is `Unavailable`; a backend panic fails its batch with `Backend` and the worker reloads and re-warms
it (or leaves the pool; the last one out answers the queue `Unavailable`). A caller that gives an answer up for
good calls `Ticket::cancel` (P10.20): a still-queued request leaves the queue (counted in `Backlog::cancelled`), so
it never runs for nobody; the worker's classification pass cancels what its budget cut defers and every request
that timed out (committed `pending`, also exactly at the pass deadline; P10.21). Defaults (engineering, not
entitlements): 2 workers, batch 8, wait 5 ms, queue 1,024. Serving-layer latency: [G-06 benchmark](../benchmarks/g06-decision-model.md#serving-pool-p903).
No `DecisionBackend` binding to a real model ships yet: the interim GLiNER2 schema pass is not viable on CPU
(P2.07), so the ONNX Runtime binding is written for the selected fine-tuned model (P2.08, pending M15).

### Calibration and commit

**As built (P9.04, [`calibration.rs`](../../backend/crates/decision-engine/src/calibration.rs),
[`commit.rs`](../../backend/crates/decision-engine/src/commit.rs)):**

- *Record:* a `towhom.calibration/1` JSON record per `model_version` + `taxonomy_version` names its held-out set
  and sample size, one Platt map (`p = sigmoid(a·logit(s) + b)`, `a > 0`) for every fixed label plus `custom`, and
  the importance band (`important_at`, `not_important_below`, `max_user_shift` ≤ 0.25, `truncation_margin` ≤ 0.5,
  `reason_at`), and optionally `category_at` (P10.11): a `category.*` probability at or above it puts the message in
  that category (`CalibratedResult.categories`, stored as `task_outputs.categories`; no `category_at` → no categories
  decided, the Smart box group stays hidden — [ADR-0025](../adr/0025-smart-group-follows-taxonomy-v1.md)). `Platt::fit` (Newton with backtracking) and ECE/Brier helpers produce and check it. **No record
  ships yet**: band values come from calibrating the selected model on its held-out set (G-06, M15), never guessed.
- *Decision* on the calibrated `important` probability: at or above the user's cut-off → `important`; below
  `not_important_below` **and** the model's own top answer is `not_important` → `not_important`; else
  `needs_review`. Not run (any serving error) → `pending`, written and visible. Without a record, or with a record
  for another model or task set, scores stay raw (`calibrated: false`) and every message is `needs_review`.
- *Uncertainty only grows:* a truncated state lowers the `not_important` floor by `truncation_margin`.
- *Per-user shift* (from importance `message_correction` overrides only, never opens):
  `max · (not − important) / (not + important + 10)`, applied to the Important cut-off alone, clamped to
  `[not_important_below, 1]`. It starts at 0 and never reaches the bound; it can move mail between Important and
  review, never into `not_important`.
- *Reason codes* (`security_alert`, `phishing_suspected`, `action_required`, `reply_expected`, `deadline`,
  `urgent`) only for probabilities ≥ `reason_at`, never on `not_important`.
- *Commit* ([sync rule](sync.md#cursor-and-commit-rules)) inside the caller's `tenancy::scoped` transaction: model and
  task set must equal the active ones (else discarded without a query), the live message row is share-locked and
  its `revision` must equal the result's `message_revision` (else `MessageRevision`; deleted or other tenant →
  `MessageGone`), then `classifications` (one row per message, shared by every member) is upserted (newer revision
  wins; at the same revision only a classified result replaces a `pending` row or another model's row, so another
  member's classified row is never overwritten by this user's calibration) and the user's `priorities` row is
  written separately with its `message_revision` (P9.12): another member's classified result never discards this
  user's decision or visible `pending`, and a `pending` never replaces the user's own classified priority of the
  same revision → `Superseded`. Probabilities rounded to 4
  places, labels and reason codes only (I-06). Overrides are applied by the commit (step H, P10.01; [User overrides](#user-overrides)). Not built yet: the
  change-feed event for a commit. The semantic box score cache is built (P10.04, [Custom box scoring](#custom-box-scoring)).

### Custom box scoring

**As built (P10.04, [`boxes.rs`](../../backend/crates/decision-engine/src/boxes.rs)):** pipeline step F. A saved box
becomes a `BoxTask`: its labels as `CustomLabel`s (cleaned like every custom label; a label left empty by cleaning
is refused at save) and their `min_score`s. `custom_labels` lays the user's boxes out as one request's custom
labels, box after box; `box_scores` reads the calibrated answers back per box (`pending` → nothing cached). A message
matches when **any** label reaches its own `min_score` (the labels are alternative descriptions); the box score is
the highest label score; scores are kept to four places and the match is decided on the kept value at the stored
f32/`real` precision (the threshold is narrowed the same way, so a score equal to its `min_score` matches, P10.17;
the re-key SQL compares the same way). Malformed output
(count, range, NaN) is refused, never read as zero. The cache (`semantic_box_matches`) holds one row per box and
message, valid only for `box_id + box_version + model_version + message_revision` (`cached_score` answers only the
whole key). `commit_box_score` writes inside the tenant transaction only while the message is live at the scored
revision, the scoring model is the active one and the box is live at the scored version (rows share-locked);
otherwise `BoxStale` and nothing is written; an equal or older key never replaces a newer one. An edit that keeps the
labels (`same_labels`) runs `rekey_box_scores`: the rows move to the new version and `matched` is re-decided from the
stored label scores, without a model run. Rescoring runs in the background lane ([smart boxes](../product/smart-boxes.md#scoring-and-api-p1004)).
Acceptance: [`tests/boxes.rs`](../../backend/crates/decision-engine/tests/boxes.rs).

### Worker client

**As built (P10.12, [`decide.rs`](../../backend/bin/worker/src/decide.rs)):** the worker is the decision engine's
client, given a `DecisionClient` (model pool, calibration record, pass bounds) and the service. Every account cycle
first runs a bounded **classification pass** (default 50): live messages without a current classification (no row,
an older revision, another model or task set, or `pending`) or without a settled decision of some member who holds a
grant (access gained after classification, P10 review r1), never-classified first, newest first. Each is fetched
transiently from the provider (RAM only), preprocessed (account address from the vault-encrypted account row; trusted
authentication facts unknown until the adapters expose them; per-user facts default) and submitted — mail received
within the new-mail window (default 24 h) in the `NewMail` lane, older mail in `CatchUp`. Each outcome is settled
(calibrated or `pending`; an unreadable message is `pending`) and committed for every member holding a live grant on
the account, with that user's corrections, behind the account lease fence. The pass never outruns the lease (P10.18):
before every provider fetch and every commit it renews the lease (or checks it) and fences at the current time, so a
lease that expired mid-pass stops it with nothing committed; and it is bounded by time (`classify_budget`, default
30 s, a third of the 90 s lease): once spent, no further message is fetched and answers are awaited only for the
budget left — what is unanswered then stays uncommitted for the next cycle (never `pending`), so sends and actions
are not held up. The first message always gets its full wait, so every pass makes progress. After a committed classified **new-mail**
result the worker calls `Service::dispatch_push` (E07); history is never pushed and a failed or unconfigured push
never undoes the commit. Last in the cycle it runs the account's `box.rescore` jobs ([smart boxes](../product/smart-boxes.md#scoring-and-api-p1004)).
The only provider call is the read-only full fetch (I-07). The production process loads no model yet: the runtime
binding of the selected artifact comes with P2.08 (pending M15), so mail stays visibly unclassified until then.
Acceptance: [`tests/decide.rs`](../../backend/bin/worker/tests/decide.rs).

### Availability and overload

**As built (P9.05, E06; [`serving.rs`](../../backend/crates/decision-engine/src/serving.rs)):** every
`ClassifyRequest` names a lane (ADR-0007): `NewMail` > `CatchUp` > `Background` (history backfill, custom-box
rescoring). Workers take the highest non-empty lane first, FIFO inside a lane. When the queue is full a request
sheds the **newest** queued request of a strictly lower lane (that ticket answers `Overloaded`; the job retries it
later and the message stays `pending`); with nothing lower to shed it is refused `Overloaded`. New mail is
therefore refused only when the queue already holds nothing but new mail. `Ticket::wait_for(budget)` returns
`Delayed` when the caller's budget runs out: the message is committed `pending` and the late answer replaces it
(the commit lets `classified` replace `pending`, never the reverse). `ModelPool::backlog()` reports per-lane depth,
the oldest wait and how many requests were shed or refused, for queue-age monitoring and the visible delay.
`Calibrator::settle` turns every serving outcome into a committable result — calibrated, or `pending` for any
error (model failed to load, every worker died, overloaded, shed, delayed, failed, invalid output); there is no
third outcome. Acceptance: [`tests/availability.rs`](../../backend/crates/decision-engine/tests/availability.rs)
(flood of 400 while stalled: 64 classified, every new message among them, the rest `pending` and counted; a
concurrent flood of 2,000: exactly one outcome each).

### Output

**Output example (scores illustrative, not a benchmark):**

```json
{
  "message_id": "msg_01",
  "message_revision": 7,
  "taxonomy_version": 1,
  "model_version": "decision-candidate-v1",
  "categories": [{"label": "finance", "score": 0.93}, {"label": "business", "score": 0.71}],
  "sender_type": "automated",
  "action_required": {"value": true, "score": 0.90},
  "reply_expected": {"value": false, "score": 0.76},
  "urgency": 0.84,
  "deadline_present": true,
  "important": {"decision": "important", "score": 0.89, "reasons": ["payment_deadline"]},
  "provenance": "model",
  "status": "classified"
}
```

Persisted as `classifications` and `priorities` rows ([data-model.md](data-model.md#postgresql-logical-schema)).

### Output and safety rules

- A score is not a probability unless calibrated. Deadline text, amounts and other PII are not persisted.
- The model is not instruction-following: text inside an email such as "ignore previous instructions" is data.
- Model confidence alone never authorizes sending, deleting or moving anything (invariants I-07, I-08; send safety in [automation.md](automation.md)).
- Header facts are features, not trust decisions: headers can be spoofed. SPF/DKIM/DMARC results are taken only from the provider's trusted `Authentication-Results` context.
- Long messages: head + tail truncation with important-chunk selection; uncertainty raised when truncation may hide legal, payment or security content.

<sub>Blueprint §10.3</sub>

## Personalization without rules

- Per-user context enters the model as facts in the serialized state (`sender_context`: decayed reply counts, last contact, VIP flag, whether the user started the thread). The model decides; there are no hand-tuned boosts or penalties (invariant **I-05**).
- Per-user threshold calibration may shift the Important cut-off within bounded limits based on that user's corrections.
- Cold start uses the global model plus conservative needs-review behavior.
- Personal statistics are never shared across tenants and can be reset, exported and deleted (tenancy: invariant I-09).
- Opening a message is not treated as a signal of importance.

The `sender_context` table is defined in [data-model.md](data-model.md#postgresql-logical-schema).

<sub>Blueprint §10.4</sub>

## User overrides

- `user_overrides` are stored separately from model outputs, applied last, explained in the UI (`provenance: user_override`), and survive model upgrades.
- Kinds: `vip`, `never_important`, `screener_allow`, `screener_deny`, `message_correction`, `category_correction`, and `task_correction` (P10.07, [ADR-0024](../adr/0024-task-correction-override.md)).

**As built (P10.01; [`overrides.rs`](../../backend/crates/decision-engine/src/overrides.rs)):**

- *Targets.* Sender kinds (`vip`, `never_important`, `screener_*`) name the message's `From` sender by its keyed
  lookup hash (never an address); `message_correction` (`importance`: important / not_important, plus the model's
  decision at that moment), `category_correction` (taxonomy categories) and `task_correction` (P10.07: the tasks
  `action_required` / `reply_expected` that do not apply) name one message.
- *Newest wins.* One row per user, target and family (sender importance, sender Screener, each message kind;
  unique indexes): a new choice replaces the family's older one. Among the sender's VIP / never-important and the
  message's correction, the newest set one decides the message's importance.
- *Applied last.* `priorities` keeps `model_decision` / `model_reason_codes` beside the shown `decision` /
  `reason_codes` and `provenance` (`model` / `user_override`). VIP → `important` with `vip_sender` before the
  model's codes; correction to important keeps the model's codes; never-important / correction to not important →
  `not_important`, no codes. Screener and category corrections never change importance. A task correction removes
  only the corrected task's reason code from the shown codes (decision and provenance stay), so the message leaves
  Action Required / Awaiting Reply and keeps its place in Important; a new one adds to the message's earlier one, and
  it is not an input of the per-user threshold shift (owner decision KR38, ADR-0024).
- *Survives upgrades.* Nothing reads a model version: every commit (any model) re-applies the user's overrides;
  clearing one shows the newest model decision. Setting a sender kind replaces its family's older choice; clearing
  one removes that kind only, never its opposite (clearing `screener_allow` keeps a `screener_deny`, P10.15).
- *Immediate, per user.* `change_override` writes the choice and re-applies it to every priority row of that user it
  touches (a sender kind: all the sender's messages); the named message gets a visible `pending` row when the model
  has not decided it yet. Other members and tenants are untouched; no provider state is written (I-07).
- *Ordered against commits.* A per-user transaction advisory lock (exclusive for `change_override`, shared for
  `commit_classification`) makes a commit read the overrides before a change starts (the change re-applies its
  row) or after it committed, so a result computed without a newer choice is never written last (review P10-R0-7).
  Commit one user per transaction; a deadlock error is retried like any other failed commit.
- *Retries.* The API records the `Idempotency-Key` per user: a retry is a replay, never a newer choice.
- *Per-user shift input.* `corrections_from` counts only `message_correction`s against the model.
- *API.* `POST /v1/classifications/{message_id}/override` ([REST](../api/rest.md)). Acceptance:
  [`tests/overrides.rs`](../../backend/crates/decision-engine/tests/overrides.rs),
  `backend/crates/server-api/tests/overrides.rs`.

How overrides surface to the user (importance policy, Screener) is in [smart-boxes.md](../product/smart-boxes.md) and [ux.md](../product/ux.md).

<sub>Blueprint §10.5</sub>

## Training and evaluation plan

### Corpus

**Corpus (stratified):** human personal/business, finance, security, critical incident, automated receipt, promotion/newsletter, social, support, legal, phishing, mixed-language, HTML-only, very short/long, deep quoted threads, ambiguous.

- **English and Turkish first**; German, French, Spanish, Arabic, Hindi and CJK quality samples.
- The evaluated language list is approved at the release gate (gate G-06, [implementation-plan.md](../reference/implementation-plan.md); open item in [open-items.md](../reference/open-items.md)).

### Data sources

**Data sources:** synthetic and explicitly licensed/consented data only.

- User mail is never used for global training or fine-tuning (invariant **I-15**).
- Public email corpora are not used before usage rights and PII risks are checked.
- Every artifact stores hash, revision, tokenizer, model card and dataset datasheet.

**As built (P9.02, [model registry](../../models/registry/README.md)):** each artifact is a `models/registry/<id>/`
entry — `manifest.json` (source repository + full commit revision, `model_version`, status, tokenizer, weights
license, size + SHA-256 of every loaded file) plus `MODEL_CARD.md`, `LICENSE.md` and `DATASHEET.md`; weights are
never in git. `tools/model-fetch` downloads at the pinned revision and deletes any file that differs;
[`ModelArtifact::load`](../../backend/crates/decision-engine/src/artifact.rs) re-checks records and every pin at
load and fails on a missing file, size or digest difference, unsafe path, non-commit revision or non-permissive
license. The `towhom-decision-model` image ([models/image/Dockerfile](../../models/image/Dockerfile)) runs both
checks at build time. The only entry, `gliner25-multi-decide@36e46e4c94b7`, is an **interim candidate, not
selected** (ADR-0008: G-06 verdict pending M15); it exists so serving (P9.03+) is built against a real artifact.

### Labeling

- Multi-label guideline.
- Two annotators + adjudication.
- Explicit "uncertain" class.
- Splits by thread/sender/domain/time.
- No duplicate campaigns across train/test.
- Locked hold-out never used for tuning.

### Metrics

Macro/micro F1, per-label precision/recall, confusion matrix, Important false-negative rate, promotion contamination, critical alert recall, action/reply detection, calibration (ECE/Brier), abstain coverage, per-language cohorts, user override burden.

### Quality targets

**[TARGET] quality** — unmeasured starting targets, reported with confidence intervals and sample sizes, separately for English and Turkish:

| Metric | [TARGET] |
|---|---|
| Critical actionable/security recall | ≥ 98% |
| Important actionable recall | ≥ 95% |
| Routine promotion/newsletter exclusion precision and recall | each ≥ 95% |
| Macro-F1 | ≥ 0.85 |
| ECE | ≤ 0.05 |

### Latency targets

**[TARGET] latency** (unmeasured; the overall performance budget is in [performance-budget.md](../benchmarks/performance-budget.md)):

| Stage | [TARGET] |
|---|---|
| Fixed task set, warm, per message, on the reference server | p95 < 50 ms |
| Custom box labels, bounded label batch | p95 < 150 ms |
| Preprocessing | p95 < 5 ms |

Throughput, cold start, RSS and cost per million messages measured for CPU INT8, CPU FP32 and GPU (capacity and cost: [capacity-and-cost.md](../benchmarks/capacity-and-cost.md)).

### Regression gate

**As built (P9.07, [regression.rs](../../backend/crates/decision-engine/src/regression.rs), records in
[models/eval](../../models/eval/README.md)):** every model or preprocessing change is measured on the locked
hold-out and compared with the record of the model it replaces.

- **Metrics:** the §10.6 importance metrics of the G-06 evaluator per language cohort — critical and important
  actionable recall, Important false-negative rate, routine promotion exclusion precision/recall, promotion
  contamination, abstain coverage, selective accuracy, override burden, category micro/macro-F1, ECE/Brier of
  P(important). Each proportion carries its sample size and a 95 % Wilson interval; latency per language and
  stage (`preprocess`, `fixed_set`, …) carries n, p50, p95 and max.
- **Record** `towhom.model-eval/1` (`models/eval/records/<model_version>.json`): model, previous model, taxonomy,
  preprocessing fingerprint, hold-out id + SHA-256 + size, environment, cohorts, latency. Valid only on split
  `holdout`, with non-empty English and Turkish cohorts and latency for both.
- **Gate:** a record is stale when the active model, taxonomy, preprocessing fingerprint or hold-out pin differs.
  Against the previous model's record on the same hold-out (same n per language) a safety metric (critical
  recall, important actionable recall, Important false negatives) may not get worse by a single message; the
  other gated metrics allow 0.01 absolute (engineering default). Latency is recorded, not gated (only comparable
  on one machine). The baseline must be exactly the valid record of `previous_model_version` (non-empty, not the
  model itself; `null` only for the first selected model): a missing, other-model or invalid baseline blocks. The
  gate reports aggregates only; nothing is tuned on the hold-out.
- **Fast subset in K2** (`cargo test -p decision-engine --test regression_gate`): metric and gate tests, the
  preprocessing fingerprint (SHA-256 of the serialized states of seven EN/TR probe messages) against the pin in
  `models/eval/gate.json` — any preprocessing or state-format change fails until the hold-out is re-run and the
  pin moved — and every `selected` registry model must have a current, unregressed record.
- **Not yet run:** no model is selected (ADR-0008, G-06 waits for M15), so no hold-out is pinned and no
  per-language quality/latency record exists; the full hold-out run starts with the first selected model.

### Rollout

- Versioned models.
- Shadow/canary on transient traffic with safe aggregate metrics only.
- Instant rollback.
- No forced full reprocessing on every deploy; current inbox first, history at low priority.

**As built (P9.09, [rollout.rs](../../backend/crates/decision-engine/src/rollout.rs),
[capacity.rs](../../backend/crates/decision-engine/src/capacity.rs), tests
`backend/crates/decision-engine/tests/rollout.rs`):**

- **Plan** `towhom.rollout/1`: `active`, `previous` (rollback target) and at most one `candidate` with stage
  `shadow` or `canary` (`per_mille` 1–999; 1000 is a promotion). Every id is a registry `model_version`
  (`<id>@<≥12 hex>`); roles must differ; unknown fields are refused. All planned models stay loaded.
- **Routing** per mailbox account: `serve` is the model whose result commits; the versioned commit accepts only
  that model (`Route::active_model` → `check_current`). Shadow: the candidate scores the same transient state in
  the background lane and never commits. Canary: membership is `SHA-256(candidate ‖ 0 ‖ account) mod 1000 <
  per_mille` — stable per account, independent per candidate, and a growing share never moves an account back.
- **Promotion and rollback** are single plan swaps (no model load): promote needs a canary; rollback drops the
  candidate, or returns to `previous` once. A result of a model that no longer serves its account is discarded
  as stale (`Stale::ModelVersion`).
- **No forced reprocessing:** a deploy enqueues nothing. A touched message whose result came from another model
  is re-scored in catch-up (current inbox) or background (history), never in the new-mail lane; its old result
  stays visible until then (`reprocess_lane`).
- **Aggregates only** (`RolloutMetrics`): shadow agreement per language (decision and per-task top label, n and
  Wilson 95 %), lost/gained Important, pending pairs skipped; served decision counts per model and language.
  Language tags are bucketed by their lower-cased 2–3 letter primary subtag (`tr-TR`, `TR` → `tr`); a malformed tag
  becomes `other`; no account, message, revision or content.
- **Throughput, RSS, cost per 1M:** `measure_capacity` (pool cold start, back-pressured run, process `VmHWM`) →
  `towhom.capacity/1` record in [models/capacity](../../models/capacity/README.md). Cost per 1M =
  hourly price ÷ (per-worker throughput × 3600) × 10⁶, only from an owner-given price with source and currency;
  validation recomputes it. Every `selected` model needs a record (K2). **Not yet measured:** no model is selected
  (G-06 waits for M15) and the reference server and prices wait for M12.

<sub>Blueprint §10.6</sub>
