# ADR-0024: Task correction override for Action Required / Awaiting Reply

- **Status:** Accepted
- **Date:** 2026-12-13
- **Sources:** blueprint §3.3 (UX-08), §4.2, §4.3, §10.5; owner decision KR38 (P10.07); `TODO.md` P10.07
- **Invariants:** I-05, I-07, I-11, I-16

## Context

- UX-08 requires that a false positive in Action Required or Awaiting Reply is correctable in one action.
- Blueprint §10.5 lists the override kinds `vip`, `never_important`, `screener_allow`, `screener_deny`,
  `message_correction` (importance) and `category_correction`. None of them says "this message does not need action"
  or "no reply is expected": the only per-message choice that touches these views is the importance correction,
  and marking a message not important to take it out of Action Required would also hide it from Important.
- The owner decided (KR38): add a new per-message override kind; the message leaves only that view and stays in
  Important, synced across devices.

## Decision

- **[DECISION] New override kind `task_correction`** (per message, family "message tasks"): its value says which of
  the binary tasks `action_required` / `reply_expected` do not apply to the message
  (`{"action_required": false, "reply_expected": false}`, labels only, I-06). The API takes it as
  `{"kind": "task_correction", "tasks": [...]}` on `POST /v1/classifications/{message_id}/override` (additive
  OpenAPI change, I-16); a new correction adds to the message's earlier one, `clear: true` removes it.
- **Applied last**, like every override (I-05: a user choice, not a classification rule): the corrected task's reason
  code leaves the user's priority row; decision and provenance of importance stay. Action Required and Awaiting Reply
  select on those reason codes, so the message leaves only that view and stays in Important. The model's own codes
  stay in `model_reason_codes`, so clearing restores them and the choice survives model upgrades.
- **Synced and view-only:** the change re-applies the user's priority row and is announced on the change feed
  (`priority.updated`), so every device of the user follows; nothing reaches the provider (I-07).
- A task correction is not an importance correction: it does not count toward the per-user threshold shift.

## Alternatives

- **Use `message_correction` (not important)** — rejected: it also removes the message from Important, which the
  owner ruled out.
- **Client-only hide list** — rejected: not synced across devices and not part of the one service layer (I-11).
- **Correct the task output itself (a `true` override as well)** — not needed by UX-08; can be added later as a value
  of the same kind.

## Consequences

- Migration `20261214000001_task_correction` widens the `user_overrides` kind and target checks.
- The decision engine, service, REST façade, generated clients and the client's action views carry the new kind.
- [Decision engine — user overrides](../architecture/decision-engine.md#user-overrides) and
  [smart boxes — action views](../product/smart-boxes.md#action-views-and-safety-net-p1007-ux-08) hold the detail.

## Enforcement

- `backend/crates/decision-engine/tests/overrides.rs` (rules, DB apply, add-up, upgrade survival, clear),
  `backend/crates/server-api/tests/overrides.rs` (`task_correction_over_http`), E09
  `backend/crates/service/tests/provider_immutability.rs` (the kind never mutates the provider),
  `apps/client/tests/action-views.test.ts`, `apps/client/tests/action-views-ui.test.tsx`,
  `apps/client/e2e/action-views.spec.ts`; OpenAPI drift check `contracts:check`.
