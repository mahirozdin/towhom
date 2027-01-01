# Smart boxes and views

> Last updated: 2026-12-30 — P26.02, P26.01, P24.07, P24.06, P24.01, P24.00, P22.02, P21.11
> Source: blueprint §4.1–§4.4 · Owner of: virtual boxes vs provider folders, box groups, classification taxonomy as the user sees it, importance policy and natural-language custom boxes

The model that answers every question on this page: [decision engine](../architecture/decision-engine.md) (I-05). Storage of model outputs, overrides and box definitions: [data model](../architecture/data-model.md).

## Physical mailbox ≠ virtual box — [DECISION]

Classification never changes provider folders, labels or flags. Virtual boxes are views computed from `decision model outputs + user overrides + query filters`. A message can appear in several virtual boxes and is never copied. Real provider mutations (archive, move, delete) happen only on explicit user action or an explicitly approved automation. Counts and pagination use a consistent snapshot. Mail outside the provider inbox does not fall back into Important.

This is invariant **I-07** ([ADR-0019](../adr/0019-virtual-boxes-never-mutate-provider.md); acceptance test E09 in the [acceptance matrix](../quality/acceptance-matrix.md)). Approved automation: [automation](../architecture/automation.md) (I-08).

<sub>Blueprint §4.1</sub>

## Box groups

| Group | Boxes |
|---|---|
| Focus | **Primary (default)**, Important, Action Required, Awaiting Reply, All Inbox, Unread / Starred (optional), Screener (when enabled) |
| Smart | Personal, Business, Finance & Invoices, Security & Accounts, Incidents & Outages, Orders & Deliveries, Promotions, Newsletters, Social, Support, Legal — one per taxonomy v1 category ([ADR-0025](../adr/0025-smart-group-follows-taxonomy-v1.md)) |
| Library | Attachments, Contacts / Company history, Custom Boxes |
| System | Sent, Drafts, Scheduled, Snoozed, Archive, Spam/Junk, Trash, provider-specific folders |

Only a server with a decision model (`classification` in its capabilities) has Important, Needs review, Action Required,
Awaiting Reply, Possibly missed and the Smart group; without one custom boxes can only be
deleted ([ADR-0030](../adr/0030-start-view-without-decision-model.md), P21.11). The start view on every server, and the one that opens when a
view is gone, is **Primary** (P26.02, owner decision KR46); Important is a view beside it. Folders and filters of the user are no boxes of this page: [folders](folders.md).

Users can hide, reorder and rename boxes. Spam and Trash are excluded from Important by default. Boxes filter; they never delete.

Owner decision KR41: the Smart group has one box for each of the decision model's eleven taxonomy v1 categories (incident, support and legal included; Travel & Reservations and Automated Notifications have no model label and no box), recorded as a deviation from the blueprint list in [ADR-0025](../adr/0025-smart-group-follows-taxonomy-v1.md).

### As built (P10.11)

- **Categories on the client:** sync delivers `MessageClassification.categories` — the user's newest
  `category_correction` (`category_provenance: user_override`, empty = in no category), else the model's categories at
  the calibration record's `category_at` cut-off ([decision engine](../architecture/decision-engine.md#calibration-and-commit));
  absent while not decided (pending, uncalibrated, or a record without `category_at`). The store keeps them per
  result (`classifications.categories`, store v12; unknown labels dropped, taxonomy order).
- **Counts from one read:** `LocalStore.boxCounts` counts every Focus view and Smart box in one statement over the
  views' scope (provider inbox of the active mailboxes; while the Screener is on, waiting and screened-out mail counts
  only in the Screener): Important unread, Needs review, Action Required, Awaiting Reply, Possibly missed (default
  window), All Inbox unread, and unread mail per Smart box. A Smart box lists `listInbox({view: 'category_<label>'})`,
  so each count equals what its list shows. The unread mail of the shared Archive, Spam and Trash (P24.01) is outside that scope and comes
  from a second statement of the same step. So does the unread mail of **Primary** (P26.01): its list and its number take the one condition
  `IN_PRIMARY` ([ADR-0037](../adr/0037-user-folders-and-filters.md#primary-pins-and-limits)) through the same `inboxWhere`, with the Screener and without what a live snooze hides; the account
  filter narrows the list only. Provider folder counts (System) come from the folder list.
- **Tree:** `apps/client/src/features/mail/MailboxTree.tsx` shows Focus (the views), Smart (only once some message in
  scope has decided categories: never a guessed threshold, never an empty group), Library (Custom boxes, opening the
  custom boxes section of the signed-in mail area) and System. Of System, Archive, Spam and Trash are one row each over all
  mailboxes, among the views at the top (P24.06), where Primary stands first and All Inbox second (P26.01); the other provider folders stand under "Folders in your accounts", one row for the same
  folder of several mailboxes (P24.07). Hide / rename /
  reorder of the built-in boxes, Attachments and Contacts in Library (their explorers have no app entry yet) and the
  Scheduled / Snoozed system views are not built yet.
- **Tests:** `apps/client/tests/box-groups.test.tsx`, `apps/client/tests/primary-view.test.ts`, `apps/client/e2e/boxes.spec.ts` (box groups),
  `backend/crates/decision-engine/tests/calibration.rs`, `backend/crates/service/tests/classification_sync.rs`.

<sub>Blueprint §4.1</sub>

## Taxonomy

Answered by the decision model ([decision engine](../architecture/decision-engine.md)):

- Category (multi-label, independent scores)
- Sender type (human / automated / mixed / unknown)
- Marketing and newsletter flags
- Financial / transactional / security / incident flags
- `action_required`
- `reply_expected`
- Urgency
- `deadline_present`
- `phishing_suspected`
- Importance (`important / not_important / needs_review`)
- Confidence
- Provenance (`model` or `user_override`)

A security notification is not important merely because it is in the security category; an invoice near its due date, a direct customer question, a critical incident or a genuine security event can be.

<sub>Blueprint §4.2</sub>

## Importance policy — [DESIGN]

1. The decision model answers the importance task for every new message using the message plus per-user context facts ([personalization without rules](../architecture/decision-engine.md)). There is no rule engine in front of or behind the model (I-05).
2. Calibrated thresholds map scores to `important`, `not_important`, `needs_review`, or `pending` (model not yet run). Uncertain human-written mail goes to Important or needs-review, never silently out of sight. All Inbox is always one step away.
3. **User overrides are final** and are not classification rules: VIP / always important, never important, Screener allow/deny, per-message correction. The newest explicit override wins.
4. "Why important?" shows short reason codes derived from the model's task outputs (for example `direct_question`, `payment_deadline`, `security_alert`, `vip_sender`). Uncertain inferences are never presented as certain.
5. Corrections apply immediately and only to that user. User mail is never used to train a global model (I-15). Overrides survive model upgrades.
6. A "possibly missed" safety net lists messages scored just below the Important threshold for the last days so false negatives can be found quickly.

Thresholds and launch languages are decided by gate G-06 ([implementation plan](../reference/implementation-plan.md), [open items](../reference/open-items.md)). Important false negatives are a tracked risk ([risks](../reference/risks.md)).

<sub>Blueprint §4.3</sub>

## Action views and safety net (P10.07, UX-08)

- **Action Required / Awaiting Reply:** provider-inbox mail of the active mailboxes whose classification carries the
  reason code `action_required` / `reply_expected` (the decision model's task above the calibrated reason cut-off),
  newest first, account filter and Screener as in the other inbox views. Uncertain results (`needs_review`) are listed
  and marked "Needs review", never presented as certain; not-important and pending results carry no codes. Date
  filter: any time, last 7 or 30 days.
- **One-action correction** (owner decision KR38, [ADR-0024](../adr/0024-task-correction-override.md)): "Doesn't need
  action" / "No reply needed" stores the per-message override `task_correction` for that task; the backend removes
  only that reason code from the user's view, so the message leaves only that view and stays in Important (or Needs
  review), synced to the user's other devices; it survives model upgrades and never touches the provider (I-07).
- **Possibly missed** (§4.3 item 6): `needs_review` mail with a calibrated score — the band just below the Important
  cut-off — received in the last 7 days by default (3 / 7 / 14 days on request; the default window is **[PROPOSED]**,
  the blueprint gives no number), with "Why is this here?".
- **Code:** views in `apps/client/src/store/importance.ts` (`inboxWhere`), screen parts in
  `apps/client/src/features/mail/ActionViews.tsx` inside `MailWorkspace` (prop `actionViews`, shown when a corrector
  is wired), the request in `apps/client/src/sync/taskCorrection.ts`, the store side `LocalStore.recordPriority`.
  Counts per action view in the tree come from `boxCounts` (P10.11, [box groups](#as-built-p1011)). In the shipped app (P10.14) the
  mail screen (`apps/client/src/features/mail/SignedInMail.tsx`) mounts the workspace with the corrector and the
  Screener decider once the session's store is open (test `apps/client/tests/app-signed-in-mail.test.tsx`).
- **Tests:** `apps/client/tests/action-views.test.ts`, `apps/client/tests/action-views-ui.test.tsx`,
  `apps/client/e2e/action-views.spec.ts`; backend `decision-engine/tests/overrides.rs`, `server-api/tests/overrides.rs`.

## Custom smart boxes — [DECISION] natural language, free, no LLM

A custom box is defined by a natural-language label description that the decision model scores as an additional task, optionally combined with plain query filters chosen in the UI (mailbox, date range, sender/domain, has attachment, unread). Query filters are ordinary list filters, not classification rules. (No LLM: I-05. Free on every plan, count limits per plan: [commercial model](commercial-model.md).)

Example (the contract's own, checked by the tests): [`contracts/box-schema/examples/customer-invoices.json`](../../contracts/box-schema/examples/customer-invoices.json).

### Constraints

- Thresholds are examples; real values come from calibration. Preview on existing mail and explicit confirmation before a box is saved.
- The product never promises to understand every free-form sentence; unsupported or ambiguous descriptions lead to a clarification step with examples.
- Filter AST is allowlisted and type-validated, with tenant isolation (I-09) and limits on nesting and predicate count. No arbitrary SQL, no user-supplied regex, no code execution.
- Semantic scores are cached by `box_id + box_version + model_version + message_revision`. Editing a box rescores only affected data at low priority; partial coverage is shown.
- `view_only` is the only action a box can have. Outbound automation is a separate policy system ([automation](../architecture/automation.md); I-08).

### Box schema contract (P10.03)

- **Schema:** [`contracts/box-schema/box-definition.v1.schema.json`](../../contracts/box-schema/box-definition.v1.schema.json) (JSON Schema 2020-12). Keys: `name` (≤ 80 chars), `version` (≥ 1), `semantic` (1–4 labels of ≤ 300 chars, `min_score` 0–1), optional `filters`, optional `sort` (`received_at` / `score`, ≤ 2 keys; absent = newest first), `action` = `view_only` (required, the only value).
- **Filter AST:** nodes `{"all": [...]}`, `{"any": [...]}`, `{"not": node}` or a predicate `{"field", "op", "value"}` from a closed table: `account_id` in/not_in; `received_at` last_days (1–3650) / after / before (RFC 3339 UTC); `sender_address` and `sender_domain` eq/in/not_in (exact, case-insensitive, any script, no wildcard); `has_attachment`, `unread` eq. No subject, body or header text field.
- **Limits** (`x-towhom-limits`): 16 KiB text, JSON nesting 16, 4 nested combinators, 32 predicates, 50 values per list.
- **Decoder:** [`domain::smart_box`](../../backend/crates/domain/src/smart_box.rs) — its own strict JSON reader (duplicate keys rejected, so no last-key-wins smuggling of `action`), typed AST, canonical JSON for storage. Unknown keys, fields and operators are errors (`unknown_key`, `unknown_field`, `unknown_operator`, …); error paths name schema keys and indices only, never user text.
- **Tenant isolation (I-09):** the definition carries no owner; the owner and the granted accounts come from the caller. An `account_id` outside the caller's grants fails as `account_not_granted`, the same as an unknown or malformed ID.
- **Tests:** `backend/crates/domain/tests/smart_box.rs` — schema ↔ Rust allowlist drift, every forbidden shape, multilingual values, and deterministic fuzz (generated definitions and byte mutations: no panic, bounded time, accepted ⇒ valid JSON, round trip, granted accounts only). The REST surface (`/v1/smart-boxes`) and scoring are P10.04 (below).

### Scoring and API (P10.04)

- **Label as model task:** a box's labels are custom labels of the decision model ([decision engine — custom box scoring](../architecture/decision-engine.md#custom-box-scoring)). A message matches when **any** label reaches its own `min_score` (labels are alternative descriptions, e.g. the same question in English and Turkish); the box score is the highest label score. Assumption recorded in P10.04 (the blueprint example has one label).
- **Lifecycle:** `POST /v1/smart-boxes` stores a **draft** and enqueues a background-lane `box.rescore` job per granted account; `GET …/{id}/preview` shows it on existing mail; `PATCH {confirm: true}` makes it **active** (explicit confirmation). An edit carries version + 1 (stale edit → `409`).
- **Preview and partial coverage:** in-scope mail = the newest 2,000 live messages of the caller's granted accounts that pass the query filters (`window_complete: false` when the caller has more). `coverage.scored` counts those whose cached key is current (box version, active model, message revision); pending ones are counted, never guessed. Matches come best first (at most 50), IDs and scores only.
- **Clarification step:** once coverage is complete, a description matching **none** (`no_matches`) or **all** (`matches_everything`, at least two messages) of the scored mail does not tell mail apart, and the client asks the user to rephrase with localized examples (P10.05). A label the model cannot take after cleaning (e.g. invisible characters only) is refused at save as `label_unusable`. No other heuristic decides ambiguity: the model's scores on the user's own mail are the signal.
- **Rescoring only affected data:** the job (`Service::rescore_smart_box`) asks the model only for in-scope messages whose key is not current and commits through the versioned commit (stale results discarded). A threshold, filter, sort or name edit re-keys the cached label scores without a model run; a label change leaves them stale. Query filters run on metadata (account, receive time, unread, attachment, sender address/domain — the From address is decrypted transiently for the comparison).
- **Worker (P10.12, [`decide.rs`](../../backend/bin/worker/src/decide.rs)):** the account worker claims the account's `box.rescore` jobs after its other work each cycle and runs `Service::rescore_smart_box` with the production `PoolBoxScorer` (each message fetched transiently from the provider, preprocessed, scored in the model pool's background lane with the box's labels, calibrated with the record's `custom` map). Passes are bounded (default 50 messages); a pass that leaves messages unscored hands the job straight back to its low-priority lane, complete coverage completes it, and a pass without progress (model unavailable or overloaded, message not returned by the provider, every result discarded as stale) is a retryable failure that waits (default 60 s) — after the job's attempt budget the coverage stays visibly partial until the next edit enqueues it again. Only a committed score is progress. A worker whose model pool serves another model than the one the service counts ends its jobs at once as `model_mismatch` (dead letter, no provider fetch or model run; P10.19), since every result would be discarded. A worker process without a loaded decision model runs no jobs: the model runtime binding comes with the model selection (P2.08, pending M15), so production previews stay pending until then. The plan's custom box count per member is enforced at create from the entitlement matrix (P15.01; Free 3, [PROPOSED] until M11): one more is `422 invalid_policy` `plan_limit_reached`; the engineering bound of 200 boxes per member still applies. Team/organization-shared boxes are not exposed.
- **Tests:** `backend/crates/decision-engine/tests/boxes.rs` (task, score, versioned cache, stale discards, re-key, tenant isolation), `backend/crates/server-api/tests/smart_boxes.rs` (HTTP lifecycle, coverage, clarification, filters, isolation, I-07), `backend/bin/worker/tests/decide.rs` (worker drains a box to full coverage in bounded passes, waits on no progress, body-driven EN/TR matches, only read-only fetches).

### Smart boxes UI (P10.05, UX-07, E10)

- **Code:** `apps/client/src/features/boxes/SmartBoxes.tsx` (screen), `apps/client/src/sync/smartBoxes.ts` (the only way to `/v1/smart-boxes`, through the generated client), `apps/client/src/store/smartBoxes.ts` (input limits, box order).
- **Create from natural language:** a name and one sentence; the client sends a version-1 definition with that sentence as the only label, no filters, newest first, `view_only`. Empty or too long text (80 / 300 characters, counted in characters of any script) is refused on the device. The label cut-off sent is `DEFAULT_MIN_SCORE` = 0.8, the contract example's value, **[PROPOSED]** until the calibration record (G-06) gives a measured one; an edit keeps the stored cut-off.
- **Preview and explanation:** the draft's preview lists the backend's matches best first, by sender and subject from this device (a match not synced here yet is shown as such), with the coverage (`n of m checked so far` while scoring is partial, a note when older mail is outside the window) and a "Check again" button. The box explains itself as "mail the decision model scores as matching your description" and "Why here?" gives a match's score as an estimate, never a certainty. "Save box" is the explicit confirmation (draft → active).
- **Clarification:** `no_matches` / `matches_everything` show a localized request to rephrase with three example descriptions and a "Rephrase" button into the correction form; `label_unusable` at save says so with an example.
- **Correction:** "Change description" edits name and first label as version + 1 (other labels, filters, sort kept) and previews again; a stale edit (`409`) reloads the box, a deleted one leaves the screen. Per-message corrections of box membership are not in the P10.04 contract; a box is corrected through its description (assumption recorded in P10.05).
- **Drag reorder:** boxes reorder by drag and drop and by Move up / Move down (keyboard). The order is the device-local setting `smart_boxes.order` (box IDs; unknown boxes follow in server order). Delete removes the box only.
- **Not built yet:** filter controls (mailbox, date range, sender/domain, attachment, unread) — the contract accepts them, the UI sends none; opening a custom box as a mail list. The Library group of the mail tree opens this screen (P10.11). Entry point (P10.14): the signed-in view's mail area has a "Custom boxes" section
  beside "Mail" (`apps/client/src/features/mail/SignedInMail.tsx`), acting in the organization the session's store was
  opened for.
- **Tests:** `apps/client/tests/smart-boxes.test.tsx` (contract shape, limits, correction, refusal kinds, order, EN/TR preview texts), `apps/client/e2e/boxes.spec.ts` (E10 in a browser: create → partial → complete preview, explanation, confirm, correction, both clarifications, drag + keyboard reorder, delete; the inbox unchanged and no provider action queued, I-07).

<sub>Blueprint §4.4</sub>
