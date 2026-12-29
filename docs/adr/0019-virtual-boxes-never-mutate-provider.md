# ADR-0019: Virtual boxes never mutate provider state

- **Status:** Accepted — extended by [ADR-0037](0037-user-folders-and-filters.md) (folders and placements) on 2026-12-29
- **Date:** 2026-12-03
- **Sources:** blueprint §4.1, §4.3, §4.4, §3.3 (UX-02, UX-10), §3.4, §8.5, §10.3, §10.5, §2.2, §17.2 (E09), §19.2 (Smart mail exit gate); owner decision D-18
- **Invariants:** I-07

## Context

- The provider is the source of truth for the mailbox ([overview](../architecture/overview.md), blueprint
  §5.1). ToWhom's classification, smart boxes, Screener and snooze add views on top of it; users may also read
  the same mailbox in other clients.
- A classifier error that moved, labelled or flagged mail at the provider would be visible everywhere and
  hard to undo; model confidence alone must never authorize moving or deleting anything (blueprint §10.3).
- The blueprint makes "virtual boxes never mutate provider" the exit gate of the Smart mail phase
  (blueprint P3; see [implementation plan](../reference/implementation-plan.md)).

## Decision

Detail: [smart boxes](../product/smart-boxes.md), [UX](../product/ux.md), [sync → snooze](../architecture/sync.md),
[decision engine](../architecture/decision-engine.md).

- **[DECISION] Physical mailbox ≠ virtual box.** Classification never changes provider folders, labels or
  flags. Virtual boxes are views computed from `decision model outputs + user overrides + query filters`; a
  message can appear in several boxes and is never copied. Boxes filter; they never delete.
- **Folders of the user (added 2026-12-29, [ADR-0037](0037-user-folders-and-filters.md)).** A folder and its filter are such a view too, and so is a
  placement, the place a user gave a message. The definition above reads `decision model outputs + user overrides + query filters +
  placements`. Moving a message into a folder of ToWhom changes nothing at the provider; moving it to a provider folder is a real mutation.
- **Smart boxes.** `view_only` is the only action a custom box can have; outbound automation is a separate
  policy system ([ADR-0011](0011-api-contracts-scopes-approvals.md)).
- **Screener (UX-10, default off, D-18).** Allow/deny is a per-user sender decision stored as a user override
  (`screener_allow` / `screener_deny`); it never deletes mail and never moves anything at the provider.
- **Overrides.** VIP, never-important and corrections are stored separately from model outputs and applied
  last; they are not provider mutations.
- **Snooze.** Virtual metadata (`snoozed_until`); the provider inbox is not changed. When due, the message
  returns to the virtual view and a push is attempted.
- **Real mutations** (archive, move, delete, flags) happen only on explicit user action or an explicitly
  approved automation, through the same idempotent action pipeline for humans and agents.
- **Consistency.** Counts and pagination use a consistent snapshot; mail outside the provider inbox does not
  fall back into Important; Spam and Trash are excluded from Important by default; virtual vs physical is
  clearly distinguished in the UI (UX-02).
- **Plan changes.** Downgrade or end of subscription never touches provider data
  ([ADR-0012](0012-billing-credits-entitlements.md)).

## Alternatives

- **Write classification back as provider folders, labels or flags** (the usual behavior of provider-side
  filters) — rejected by §4.1: classification is a view, not a mutation.
- **Screener that moves first-time senders into a provider folder** — rejected by UX-10.
- **Snooze implemented by moving the message out of the provider inbox** — rejected by §8.5.

## Consequences

- Other mail clients on the same mailbox do not see ToWhom's classification, Screener or snooze state.
- Every box is a computed view; counts and pagination need a consistent snapshot.
- Archive, move and delete stay explicit user actions (or explicitly approved automation).

## Enforcement

- Acceptance test **E09** (classification, override and Screener never change provider folders, labels or
  flags) — [acceptance matrix](../quality/acceptance-matrix.md); wired in `TODO.md` P10, re-run in P17.
- Critical path: `backend/crates/provider-*/**`, `apps/client/src/sync/**` → `.claude/rules/sync-send.md` (I-07).
