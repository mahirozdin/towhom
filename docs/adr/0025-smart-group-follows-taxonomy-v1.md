# ADR-0025: The Smart box group follows the decision model's taxonomy v1

- **Status:** Accepted
- **Date:** 2026-12-17
- **See also:** [ADR-0030](0030-start-view-without-decision-model.md) (2026-12-24): without the `classification` flag no Smart box, Important or review view is shown
- **Sources:** blueprint §4.1 (box groups), §4.2 (taxonomy), §10.3; owner decision KR41 (P10.11); `TODO.md` P10.11
- **Invariants:** I-05, I-07, I-16, I-17

## Context

- Blueprint §4.1 lists ten Smart boxes: Personal, Business, Finance & Invoices, Orders & Deliveries, Security &
  Accounts, Travel & Reservations, Automated Notifications, Newsletters, Promotions, Social.
- The decision model's fixed task set (taxonomy v1, [decision engine](../architecture/decision-engine.md)) answers
  eleven categories: `personal`, `business`, `finance`, `security`, `incident`, `receipt`, `promotion`, `newsletter`,
  `social`, `support`, `legal`. Travel and Automated Notifications have no model label; incident, support and legal
  have no box. A box without a model label would need a rule or a guess (I-05 forbids both).
- The owner decided (KR41): every one of the eleven taxonomy v1 categories becomes a box (incident, support and
  legal included); the deviation from the blueprint list is recorded here.

## Decision

- **[DECISION] Smart group = taxonomy v1:** one box per category, in taxonomy order — Personal, Business, Finance &
  Invoices, Security & Accounts, Incidents & Outages, Orders & Deliveries (`receipt`), Promotions, Newsletters,
  Social, Support, Legal. Travel & Reservations and Automated Notifications are not boxes until a taxonomy version
  answers them (a model change, never a rule).
- **Categories come from a measured cut-off only:** the calibration record gains an optional `category_at`; a message
  is in a category when that category's calibrated probability reaches it. A record without it (and every
  uncalibrated or pending result) decides no categories, and the Smart group is not shown rather than shown empty.
- **The user's category correction is final** (`category_correction`, applied last): sync delivers the corrected
  categories with `user_override` provenance, else the model's (`MessageClassification.categories`, additive
  OpenAPI change, I-16). Boxes are views: nothing reaches the provider (I-07).

## Alternatives

- **The blueprint's ten boxes** — rejected by the owner: two boxes would have no model answer, three answered
  categories no box.
- **Map Travel / Automated Notifications from other outputs (e.g. `sender_type = automated`)** — rejected: a
  hand-written mapping is a rule in the classification path (I-05).

## Consequences

- The frozen blueprint is unchanged (I-17); [smart boxes — box groups](../product/smart-boxes.md#box-groups) holds the
  living list.
- Category counts stay empty until the selected model's calibration record carries `category_at` (G-06, M15).

## Enforcement

- `backend/crates/decision-engine/tests/calibration.rs` (`categories_need_the_records_category_cut_off`),
  `backend/crates/service/tests/classification_sync.rs` (`categories_and_category_corrections_reach_only_the_callers_sync`),
  `apps/client/tests/box-groups.test.tsx`, `apps/client/e2e/boxes.spec.ts` (box groups); OpenAPI drift check
  `contracts:check`.
