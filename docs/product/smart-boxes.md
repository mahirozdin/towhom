# Smart boxes and views

> Last updated: 2026-12-03 — P0.02
> Source: blueprint §4.1–§4.4 · Owner of: virtual boxes vs provider folders, box groups, classification taxonomy as the user sees it, importance policy and natural-language custom boxes

The model that answers every question on this page: [decision engine](../architecture/decision-engine.md) (I-05). Storage of model outputs, overrides and box definitions: [data model](../architecture/data-model.md).

## Physical mailbox ≠ virtual box — [DECISION]

Classification never changes provider folders, labels or flags. Virtual boxes are views computed from `decision model outputs + user overrides + query filters`. A message can appear in several virtual boxes and is never copied. Real provider mutations (archive, move, delete) happen only on explicit user action or an explicitly approved automation. Counts and pagination use a consistent snapshot. Mail outside the provider inbox does not fall back into Important.

This is invariant **I-07** ([ADR-0019](../adr/0019-virtual-boxes-never-mutate-provider.md); acceptance test E09 in the [acceptance matrix](../quality/acceptance-matrix.md)). Approved automation: [automation](../architecture/automation.md) (I-08).

<sub>Blueprint §4.1</sub>

## Box groups

| Group | Boxes |
|---|---|
| Focus | **Important (default)**, Action Required, Awaiting Reply, All Inbox, Unread / Starred (optional), Screener (when enabled) |
| Smart | Personal, Business, Finance & Invoices, Orders & Deliveries, Security & Accounts, Travel & Reservations, Automated Notifications, Newsletters, Promotions, Social |
| Library | Attachments, Contacts / Company history, Custom Boxes |
| System | Sent, Drafts, Scheduled, Snoozed, Archive, Spam/Junk, Trash, provider-specific folders |

Users can hide, reorder and rename boxes. Spam and Trash are excluded from Important by default. Boxes filter; they never delete.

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

## Custom smart boxes — [DECISION] natural language, free, no LLM

A custom box is defined by a natural-language label description that the decision model scores as an additional task, optionally combined with plain query filters chosen in the UI (mailbox, date range, sender/domain, has attachment, unread). Query filters are ordinary list filters, not classification rules. (No LLM: I-05. Free on every plan, count limits per plan: [commercial model](commercial-model.md).)

```json
{
  "name": "Customer invoices awaiting payment",
  "version": 1,
  "semantic": [
    {"label": "a customer asks for payment or sends an invoice that must be paid", "min_score": 0.8}
  ],
  "filters": {"all": [
    {"field": "received_at", "op": "last_days", "value": 30},
    {"field": "account_id", "op": "in", "value": ["acc_01"]}
  ]},
  "sort": [{"field": "received_at", "direction": "desc"}],
  "action": "view_only"
}
```

### Constraints

- Thresholds are examples; real values come from calibration. Preview on existing mail and explicit confirmation before a box is saved.
- The product never promises to understand every free-form sentence; unsupported or ambiguous descriptions lead to a clarification step with examples.
- Filter AST is allowlisted and type-validated, with tenant isolation (I-09) and limits on nesting and predicate count. No arbitrary SQL, no user-supplied regex, no code execution.
- Semantic scores are cached by `box_id + box_version + model_version + message_revision`. Editing a box rescores only affected data at low priority; partial coverage is shown.
- `view_only` is the only action a box can have. Outbound automation is a separate policy system ([automation](../architecture/automation.md); I-08).

The box schema contract lives in `contracts/box-schema/`.

<sub>Blueprint §4.4</sub>
