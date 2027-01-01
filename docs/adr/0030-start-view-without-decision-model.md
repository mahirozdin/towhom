# ADR-0030: Without a decision model the app opens All Inbox and shows only what works

- **Status:** Accepted — start view, custom boxes and local notifications amended by [ADR-0037](0037-user-folders-and-filters.md) on 2026-12-29
- **Date:** 2026-12-24
- **Sources:** owner approval 2026-12-24; live run against a real Gmail account 2026-12-24; blueprint §1.3, §3.2,
  §4.1, §6.6; ADR-0008, ADR-0011, ADR-0013, ADR-0025
- **Invariants:** I-02, I-05, I-07, I-14, I-16, I-17

## Context

- The blueprint makes Important the default landing view and introduces it, categories and VIP senders during
  onboarding (§1.3, §3.2 step 5, §4.1). That assumes a decision model. None is selected (G-06, pending M15), the
  worker process loads none (`backend/bin/worker/src/main.rs`) and no calibration record ships; without a record every
  scored message would be `needs_review` ([decision engine](../architecture/decision-engine.md#calibration-and-commit)).
- On such a server the app opens on an empty Important that says "Nothing important right now", which is untrue: the
  mail was never looked at. Needs review holds the whole inbox (`IS_REVIEW` matches a missing decision,
  `apps/client/src/store/importance.ts`). Action Required, Awaiting Reply and Possibly missed get nothing from a
  model, and a custom box reports partial coverage that never advances.
- New-mail push follows a classification commit and goes only to members whose decision is `important`
  (`backend/bin/worker/src/decide.rs`, `events::push::dispatch`). Without a model only due reminders are pushed, while
  onboarding promises "a notification when important mail arrives".
- AI has the same gap. The API process binds neither AI nor BYOK (`with_ai`, `with_byok` and `with_models` have no
  production caller) and every `ModelProvider` implementation is a mock, an evaluation provider or a test double, yet
  onboarding has an AI step and Settings offers a key form.
- ADR-0008 forbids disabling classification silently, so hiding needs a visible statement.

## Decision

- **[DECISION] The server states what it offers.** `GET /v1/capabilities` lists `classification` and `ai` in
  `features`. `classification` means the deployment is configured with a selected model **and** its calibration record;
  `ai` means at least one real model provider can serve requests. Both follow configuration, not momentary health. A
  missing flag means "not offered", which is also right for older servers. `features` is already an additive list of
  strings, so the contract schema does not change (I-16). The client uses the flags of its latest successful handshake
  and never infers them from local data.
- **[DECISION] Without `classification`:**

  | Element | Behaviour |
  |---|---|
  | Start view, and the fallback when a selected view disappears | All Inbox |
  | Important, Needs review, Action Required, Awaiting Reply, Possibly missed | Absent from the tree, shortcuts and command palette |
  | Smart boxes | Absent, as today (ADR-0025) |
  | Custom boxes | No creation; boxes that already exist stay listed and removable |
  | Row label "not sorted yet", "Why important?" | Absent |
  | Screener, provider folders, search, reminders | Unchanged: they depend on the user or the provider, not on the model |
  | Onboarding | No introduction of Important, categories, VIP or review; it introduces All Inbox and says that nothing is moved at the provider |
  | Settings | One line: automatic sorting is off on this server and all mail is in All Inbox |

  No text gives a date or says "coming soon". Stored user corrections are kept. A provider's own "Important" folder
  may appear as a provider folder, never as ToWhom's Important.
- **[DECISION] Without `classification`, every new unread INBOX message is notified while the app is open.**
  - The client raises a local notification from the change feed for a message that is new, unread and in the provider
    inbox, once per message, if the user turned notifications on and the surface can show them.
  - The first snapshot, history backfill and a cursor reset raise none.
  - The text is opaque unless the user opted in to sender and subject and policy allows it, as for push (§6.6).
  - No importance is guessed or implied. Onboarding and Settings say that new-mail notifications arrive only while the
    app is open.
  - Background push is unchanged: due reminders only. There is no "push every message" path on the server.
- **[DECISION] With `classification`, documented behaviour applies unchanged:** Important is the start view, and
  new-mail notifications are for the member's `important` decisions only
  ([client — notifications](../architecture/client.md#notifications)).
- **[DECISION] Without `ai`, AI is hidden.** No AI button in mail, composer or search, no onboarding AI step, no model
  list and no key form. Settings shows only "This server does not offer AI." If the user has a recorded AI consent or a
  stored key, the controls to withdraw or remove it stay.
- **A temporary outage is not "no model".** The flag stays; affected mail is `pending` and visible (ADR-0008, E06).

**Amendment 2026-12-29** (owner decision KR46, [ADR-0037](0037-user-folders-and-filters.md); in force when P25 and P26 land):

- **[DECISION] The start view and the fallback are Primary on every server,** with and without `classification`. All Inbox stays in the tree. This
  replaces "All Inbox" in the first row of the table and "Important is the start view" above; Important stays a view where a model exists.
- **[DECISION] Folders of the user are not custom boxes.** They need no model, so the "Custom boxes" row does not apply to them.
- **[DECISION] Without `classification`** a message in Primary is notified as above; a message in a folder only when that folder's switch is on, which is
  off for a new folder ([folders](../product/folders.md#notifications)). A message whose headers are not known in time counts as Primary.

This deviates from blueprint §1.3 and §4.1 (Important as default landing view) and §3.2 steps 5 and 6 only while the
flags are absent. The Settings line meets "never silently hidden" on such a server.

## Alternatives

- **Keep the empty Important as start view** — rejected: it states something untrue about the user's mail.
- **Sort with header heuristics or a BYOK LLM until a model exists** — rejected: breaks I-05.
- **Turn on the interim candidate** — rejected: on the synthetic G-06 set it caught none of the 20 critical messages
  in either language ([G-06](../benchmarks/g06-decision-model.md)), and without calibration everything stays in Needs
  review.
- **Infer "no model" on the client from missing results** — rejected: it looks the same as an outage or a first sync,
  where pending mail must stay visible.
- **Background push for every new message** — rejected for now: it is a new server path past the `important` rule and
  needs its own decision on volume and preference.
- **No new-mail notification without a model** — rejected: a daily client that is open must announce new mail.

## Consequences

- The product makes no automatic-sorting or AI promise on such a server. Once a server announces a flag, the views
  return without a client release.
- With the app closed there is no new-mail notification until a model is bound. This is a stated gap.
- Every important-view, box and onboarding test needs both states; the existing tests keep running with the flag on.
- The API and the worker are separate processes: the flag and the loaded model must come from the same deployment
  setting, otherwise the app would show views that never fill.
- A real BYOK provider adapter is separate work; the `ai` flag must not be set before it exists.
- Documents that state the important-only rule as unconditional need the "with a model" condition:
  [client — notifications](../architecture/client.md#notifications), [UX](../product/ux.md) (onboarding, start view)
  and [smart boxes](../product/smart-boxes.md#box-groups). They change with the tasks below.

## Enforcement

All rows are new tests; none existed when this was decided.

| Rule | Added by |
|---|---|
| Real app without flags: starts on All Inbox; no model-fed view, shortcut, palette entry, row label, AI control or onboarding claim; Settings states both. With the flags: blueprint behaviour | P21.11 (`apps/client/tests/app-without-model.test.tsx`) |
| Capabilities report each flag only when its configuration is complete | P21.11 (`backend/bin/api/tests/root.rs`; `ai`: `backend/crates/service/tests/byok.rs`; `classification` has no setting yet, its test comes with the model binding) |
| Notifications without a model: first snapshot 0, backfill 0, new unread inbox message 1, same change twice 1, already read 0, other folder 0; with a model only `important` | P21.09 (`apps/client/tests/app-notify.test.tsx`) |
| The shipped app wires these sources (no test-only props) | P21.01 |

Existing gates that stay in force: `contracts:check` (I-16), `i18n:check` (I-14), `arch:check` ARCH-DECISION (I-05), and
the acceptance tests E06, E09 and E11.
